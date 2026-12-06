#!/usr/bin/env node
// Load test of the master's git proxy (task VM-857): N parallel full clones of a repo through the proxy, measuring the
// proxy process (RSS, CPU, duration) and, separately, the upstream git server's process tree.
//
//   pnpm --filter @vibem/shared --filter @vibem/master build   (or `pnpm typecheck`: the script imports dist/)
//   node scripts/git-proxy-load.mjs [--repo <path or url>] [--clones 1,4,8] [--limits 0,4] [--json <file>]
//
// `--repo` defaults to this checkout (mirrored with full history into a temp dir). `--limits`: `git.proxy_max_active`
// per scenario, 0 = no limit. Upstream = the built-in provider's smart HTTP server (`git http-backend`, as for a master
// without Gitea) and the proxy each run in a process of their own on a free port of 3101–3119; the clones are plain
// `git clone` processes. Linux only (/proc).
import { execFile, spawn } from 'node:child_process';
import { createRequire } from 'node:module';
import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

const run = promisify(execFile);
const ROOT = resolve(fileURLToPath(new URL('..', import.meta.url)));
const SECRET = 'vbm_load-upstream-secret';
const RUN = '01RUNLOADTEST00000000000001';

async function listenOnTestPort(app) {
  for (let port = 3101; port <= 3119; port++) {
    try {
      await app.listen({ port, host: '127.0.0.1' });
      return port;
    } catch (err) {
      if (err?.code !== 'EADDRINUSE') throw err;
    }
  }
  throw new Error('no free port in 3101–3119');
}

/** Child roles: `--serve upstream <root>` and `--serve proxy <upstream url> <max active>`. Print `READY <json>`. */
async function serve(role, a, b) {
  // fastify is a dependency of the master package, not of the root.
  const Fastify = createRequire(join(ROOT, 'packages/master/package.json'))('fastify');
  const dist = (p) => import(join(ROOT, 'packages/master/dist', p));
  const app = Fastify();
  if (role === 'upstream') {
    const { BuiltinGitProvider } = await dist('git/builtin.js');
    const { registerGitHttp } = await dist('git/http.js');
    registerGitHttp(app, new BuiltinGitProvider({ root: a, baseUrl: 'http://127.0.0.1/' }), (s) =>
      s === SECRET ? { kind: 'owner' } : undefined,
    );
    const port = await listenOnTestPort(app);
    console.log(`READY ${JSON.stringify({ url: `http://127.0.0.1:${port}/git` })}`);
    return;
  }
  const { GitReadProxy, registerGitReadProxy } = await dist('git/read-proxy.js');
  const { GitProxyLimiter, DEFAULT_GIT_PROXY_LIMITS } = await dist('git/proxy-limiter.js');
  const max = Number(b);
  const limiter = max > 0 ? new GitProxyLimiter(() => ({ ...DEFAULT_GIT_PROXY_LIMITS, maxActive: max })) : undefined;
  const proxy = new GitReadProxy();
  const { token } = proxy.issue(RUN, 'project');
  const authorization = `Basic ${Buffer.from(`owner:${SECRET}`).toString('base64')}`;
  registerGitReadProxy(
    app,
    proxy,
    { resolve: async ({ repo }) => ({ url: `${a}/${repo}.git`, project: 'load', authorization }) },
    undefined,
    undefined,
    undefined,
    limiter,
  );
  if (limiter) {
    // Peak active/queued as the limiter saw them, read by the driver at the end.
    process.on('SIGUSR2', () => console.log(`STATS ${JSON.stringify(limiter.stats())}`));
  }
  const port = await listenOnTestPort(app);
  console.log(`READY ${JSON.stringify({ url: `http://vibem-run:${token}@127.0.0.1:${port}/git-proxy` })}`);
}

function child(args) {
  const p = spawn(process.execPath, [fileURLToPath(import.meta.url), '--serve', ...args], {
    stdio: ['ignore', 'pipe', 'inherit'],
  });
  const lines = [];
  let buf = '';
  p.stdout.on('data', (d) => {
    buf += d;
    let i;
    while ((i = buf.indexOf('\n')) >= 0) {
      lines.push(buf.slice(0, i));
      buf = buf.slice(i + 1);
    }
  });
  const line = (prefix) =>
    new Promise((res, rej) => {
      const t = setInterval(() => {
        const l = lines.findIndex((x) => x.startsWith(prefix));
        if (l >= 0) {
          clearInterval(t);
          res(JSON.parse(lines.splice(l, 1)[0].slice(prefix.length + 1)));
        } else if (p.exitCode !== null) {
          clearInterval(t);
          rej(new Error(`child exited ${p.exitCode}`));
        }
      }, 20);
    });
  return { p, line };
}

const PAGE = 4096;
const TICKS = 100;
async function procStat(pid) {
  try {
    const stat = await readFile(`/proc/${pid}/stat`, 'utf8');
    const f = stat.slice(stat.lastIndexOf(')') + 2).split(' ');
    return {
      ppid: Number(f[1]),
      cpu: (Number(f[11]) + Number(f[12])) / TICKS,
      /** CPU of exited, reaped children (the upstream's finished git processes). */
      childCpu: (Number(f[13]) + Number(f[14])) / TICKS,
      rss: Number(f[21]) * PAGE,
    };
  } catch {
    return undefined;
  }
}
/** RSS and CPU of a process and (with `tree`) its descendants. */
async function sample(pid, tree) {
  if (!tree) return procStat(pid);
  const all = new Map();
  for (const name of await readdir('/proc')) {
    if (!/^\d+$/.test(name)) continue;
    const s = await procStat(Number(name));
    if (s) all.set(Number(name), s);
  }
  const keep = new Set([pid]);
  let grew = true;
  while (grew) {
    grew = false;
    for (const [p, s] of all) {
      if (keep.has(p) || !keep.has(s.ppid)) continue;
      keep.add(p);
      grew = true;
    }
  }
  let rss = 0;
  let cpu = all.get(pid)?.childCpu ?? 0;
  for (const p of keep) {
    const s = all.get(p);
    if (!s) continue;
    rss += s.rss;
    cpu += s.cpu;
  }
  return { rss, cpu };
}

const mb = (n) => Math.round((n / 1048576) * 10) / 10;

async function scenario({ repoName, upstreamUrl, upstreamPid, clones, limit, work }) {
  const proxy = child(['proxy', upstreamUrl, String(limit)]);
  const { url } = await proxy.line('READY');
  await new Promise((r) => setTimeout(r, 300));
  const before = await sample(proxy.p.pid, false);
  const upBefore = await sample(upstreamPid, true);
  let peak = before.rss;
  let upPeak = 0;
  let stop = false;
  const sampler = (async () => {
    while (!stop) {
      const s = await sample(proxy.p.pid, false);
      if (s) peak = Math.max(peak, s.rss);
      const u = await sample(upstreamPid, true);
      if (u) upPeak = Math.max(upPeak, u.rss);
      await new Promise((r) => setTimeout(r, 100));
    }
  })();
  const t0 = performance.now();
  const durations = await Promise.all(
    Array.from({ length: clones }, async (_, i) => {
      const start = performance.now();
      await run('git', ['clone', '-q', `${url}/${repoName}.git`, join(work, `clone-${limit}-${clones}-${i}`)], {
        env: { ...process.env, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null', GIT_TERMINAL_PROMPT: '0' },
        maxBuffer: 1 << 20,
      });
      return (performance.now() - start) / 1000;
    }),
  );
  const wall = (performance.now() - t0) / 1000;
  stop = true;
  await sampler;
  const after = await sample(proxy.p.pid, false);
  const upAfter = await sample(upstreamPid, true);
  let limiterStats;
  if (limit > 0) {
    proxy.p.kill('SIGUSR2');
    limiterStats = await proxy.line('STATS');
  }
  proxy.p.kill();
  await rm(join(work, 'x'), { recursive: true, force: true });
  for (let i = 0; i < clones; i++)
    await rm(join(work, `clone-${limit}-${clones}-${i}`), { recursive: true, force: true });
  const cpu = after.cpu - before.cpu;
  return {
    clones,
    limit: limit || 'none',
    wall_s: Math.round(wall * 10) / 10,
    clone_s: { min: Math.round(Math.min(...durations) * 10) / 10, max: Math.round(Math.max(...durations) * 10) / 10 },
    proxy: {
      rss_before_mb: mb(before.rss),
      rss_peak_mb: mb(peak),
      rss_growth_mb: mb(peak - before.rss),
      cpu_s: Math.round(cpu * 100) / 100,
      cpu_pct_of_core: Math.round((cpu / wall) * 100),
    },
    upstream_tree: {
      rss_peak_mb: mb(upPeak),
      cpu_s: Math.round((upAfter.cpu - upBefore.cpu) * 10) / 10,
    },
    ...(limiterStats
      ? {
          limiter: {
            peak_active: limiterStats.peak_active,
            peak_queued: limiterStats.peak_queued,
            max_wait_s: Math.round(limiterStats.wait_ms.max / 100) / 10,
            bytes_sent_mb: mb(limiterStats.bytes_down),
          },
        }
      : {}),
  };
}

async function main() {
  const arg = (name, dflt) => {
    const i = process.argv.indexOf(`--${name}`);
    return i >= 0 ? process.argv[i + 1] : dflt;
  };
  const repo = arg('repo', ROOT);
  const clones = arg('clones', '1,4,8').split(',').map(Number);
  const limits = arg('limits', '0,4').split(',').map(Number);
  const work = await mkdtemp(join(tmpdir(), 'vibem-proxy-load-'));
  let upstream;
  try {
    const repoName = 'code';
    await run('git', ['clone', '-q', '--mirror', repo, join(work, 'git/repos', `${repoName}.git`)]);
    // A mirror of a checkout with alternates: repack so the upstream serves every object itself.
    await run('git', ['-C', join(work, 'git/repos', `${repoName}.git`), 'repack', '-a', '-d', '-q']);
    await rm(join(work, 'git/repos', `${repoName}.git`, 'objects/info/alternates'), { force: true });
    const { stdout } = await run('git', ['-C', join(work, 'git/repos', `${repoName}.git`), 'count-objects', '-v']);
    const sizePack = Number(/size-pack: (\d+)/.exec(stdout)?.[1] ?? 0) * 1024;
    const { stdout: commits } = await run('git', [
      '-C',
      join(work, 'git/repos', `${repoName}.git`),
      'rev-list',
      '--all',
      '--count',
    ]);
    upstream = child(['upstream', join(work, 'git')]);
    const { url: upstreamUrl } = await upstream.line('READY');
    const results = [];
    for (const limit of limits) {
      for (const n of clones) {
        const r = await scenario({ repoName, upstreamUrl, upstreamPid: upstream.p.pid, clones: n, limit, work });
        results.push(r);
        console.error(JSON.stringify(r));
      }
    }
    const report = {
      at: new Date().toISOString(),
      repo: { pack_mb: mb(sizePack), commits: Number(commits.trim()) },
      node: process.version,
      results,
    };
    const out = arg('json');
    if (out) await writeFile(out, `${JSON.stringify(report, null, 2)}\n`);
    console.log(
      [
        `repo: ${report.repo.pack_mb} MiB pack, ${report.repo.commits} commits`,
        '| clones | limit | wall s | clone s (min–max) | proxy RSS before → peak (MiB) | proxy RSS growth | proxy CPU s (% core) | upstream tree peak RSS MiB / CPU s | limiter peak active / queued, max wait s |',
        '|---|---|---|---|---|---|---|---|---|',
        ...results.map(
          (r) =>
            `| ${r.clones} | ${r.limit} | ${r.wall_s} | ${r.clone_s.min}–${r.clone_s.max} | ${r.proxy.rss_before_mb} → ${r.proxy.rss_peak_mb} | +${r.proxy.rss_growth_mb} | ${r.proxy.cpu_s} (${r.proxy.cpu_pct_of_core} %) | ${r.upstream_tree.rss_peak_mb} / ${r.upstream_tree.cpu_s} | ${r.limiter ? `${r.limiter.peak_active} / ${r.limiter.peak_queued}, ${r.limiter.max_wait_s}` : '–'} |`,
        ),
      ].join('\n'),
    );
  } finally {
    upstream?.p.kill();
    await rm(work, { recursive: true, force: true });
  }
}

if (process.argv[2] === '--serve') await serve(process.argv[3], process.argv[4], process.argv[5]);
else await main();
