// The run container's clone step (task VM-951): `images/vibemachine-run/vibem-clone.mjs` clones a plan's repos with
// real git through the master's git proxy (a real proxy in front of a real smart HTTP server), using the session git
// config the node writes (proxy rewrite + credential helper reading the token from the env). Also the node's side: the
// markers, the step it reports and the run's failure reason.
import { execFile, spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
import { createServer, request as httpRequest, type Server } from 'node:http';
import type { Socket } from 'node:net';
import { chmod, mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { listenOnTestPort } from '../../master/test/ports.js';
import { startReadProxyStand, type ReadProxyStand } from '../../master/test/read-proxy-stand.js';
import {
  cloneExitReason,
  CLONE_FAILED_EXIT,
  CloneStepTracker,
  cloneMarkerAt,
  parseCloneLine,
  watchCloneStep,
  writeClonePlan,
  type CloneProbe,
  type ClonePlan,
  type ClonePlanRepo,
} from './clone-plan.js';
import { captureCloneSnapshot, hostSnapshotSource } from './clone-snapshot.js';
import { credentialHelperScript, deadPushUrl, readProxyRewrites, sessionGitConfig } from './workspace.js';

const SCRIPT = fileURLToPath(new URL('../../../images/vibemachine-run/vibem-clone.mjs', import.meta.url));
const run = promisify(execFile);
const RUN = '01RUNCLONE0000000000000001';
const BRANCH = 'vibem/run-01runclone';
const REMOTE = (name: string) => `http://git.example.invalid/acme/${name}.git`;

let tmp: string;
let stand: ReadProxyStand;
let token: string;
let meta: string;
let ws: string;

/** The session's git config as the node writes it: record remotes rewritten to the proxy, the helper reads the env. */
async function sessionConfig(names: string[], proxyUrl = stand.proxyUrl): Promise<string> {
  const helper = join(meta, 'git-credential-vibem');
  await writeFile(helper, credentialHelperScript([], undefined, proxyUrl));
  await chmod(helper, 0o755);
  const repos = names.map((n) => ({ name: n, remote: REMOTE(n) }));
  const creds = Object.fromEntries(
    names.map((n) => [n, { username: 'x', token: 'node-only', origin: 'http://git.example.invalid' }]),
  );
  const path = join(meta, 'gitconfig');
  await writeFile(path, sessionGitConfig(helper, [], [], readProxyRewrites(proxyUrl, repos, creds)));
  return path;
}

const gitEnv = (gitconfig: string, readToken = token) => ({
  ...process.env,
  GIT_CONFIG_GLOBAL: gitconfig,
  GIT_CONFIG_NOSYSTEM: '1',
  GIT_TERMINAL_PROMPT: '0',
  VIBEM_GIT_READ_TOKEN: readToken,
});

/** Runs the clone step like the entrypoint does; returns its exit code and stderr. */
async function cloneStep(
  plan: ClonePlan,
  env: NodeJS.ProcessEnv,
  metaDir = meta,
): Promise<{ code: number; stderr: string }> {
  const path = await writeClonePlan(metaDir, plan);
  try {
    const { stderr } = await run(process.execPath, [SCRIPT, path], { env });
    return { code: 0, stderr };
  } catch (err) {
    const e = err as { code?: number; stderr?: string };
    return { code: e.code ?? 1, stderr: e.stderr ?? '' };
  }
}

const git = async (dir: string, ...args: string[]) =>
  (await run('git', ['-C', dir, ...args], { env: { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null' } })).stdout.trim();

const repo = (name: string, over: Partial<ClonePlanRepo> = {}): ClonePlanRepo => ({
  name,
  role: 'code',
  dir: join(ws, name),
  path: name,
  remote: REMOTE(name),
  track: 'main',
  ...over,
});

beforeEach(async () => {
  tmp = await mkdtemp(join(tmpdir(), 'vibem-clone-step-'));
  stand = await startReadProxyStand(
    join(tmp, 'upstream'),
    { shop: { workspace: 'shop-code', lib: 'shop-lib', docs: 'shop-docs', empty: 'shop-empty' } },
    { [RUN]: 'shop' },
  );
  token = stand.proxy.issue(RUN, 'project').token;
  meta = join(tmp, 'session', 'meta');
  ws = join(tmp, 'session', 'ws');
  await mkdir(meta, { recursive: true });
  await mkdir(ws, { recursive: true });
});

afterEach(async () => {
  await stand.close();
  await rm(tmp, { recursive: true, force: true });
});

describe('clone step in the run container (VM-951)', () => {
  it('clones workspace, code and reference repos through the proxy onto the session branch', async () => {
    await stand.seeder.commitFiles({
      repo: 'shop-docs',
      files: [{ path: 'GUIDE.md', content: 'guide\n' }],
      message: 'docs',
    });
    const gitconfig = await sessionConfig(['shop-code', 'shop-lib', 'shop-docs']);
    const pushurl = 'https://master.example/git-proxy/shop-code.git';
    const plan: ClonePlan = {
      version: 1,
      branch: BRANCH,
      repos: [
        // Listed out of order: the workspace is cloned first anyway (the others live inside it).
        repo('shop-lib', { dir: join(ws, 'libs', 'lib'), path: 'libs/lib', pushurl: deadPushUrl('lib') }),
        repo('shop-code', { role: 'workspace', dir: ws, pushurl, exclude: ['/libs/lib/', '/docs/'] }),
        repo('shop-docs', { role: 'reference', dir: join(ws, 'docs'), path: 'docs' }),
      ],
    };
    const res = await cloneStep(plan, gitEnv(gitconfig));
    expect(res.code).toBe(0);
    const events = res.stderr.split('\n').map(parseCloneLine).filter(Boolean);
    expect(events[0]).toEqual({ kind: 'started', repos: 3 });
    expect(events.map((e) => e!.kind).filter((k) => k !== 'progress')).toEqual([
      'started',
      'repo',
      'repo',
      'repo',
      'ok',
    ]);
    // Progress markers (VM-1560) name the repo and a stage.
    for (const e of events.filter((e) => e!.kind === 'progress'))
      expect(e).toMatchObject({ repo: expect.stringMatching(/^shop-/), stage: expect.any(String) });
    expect(events.filter((e) => e!.kind === 'repo').map((e) => (e as { repo: { name: string } }).repo.name)).toEqual([
      'shop-code',
      'shop-lib',
      'shop-docs',
    ]);
    // Workspace and code repo on the session branch at the remote's main; a full clone with every remote branch.
    expect(await git(ws, 'symbolic-ref', '--short', 'HEAD')).toBe(BRANCH);
    expect(await readFile(join(ws, 'README.md'), 'utf8')).toBe('# shop-code\n');
    expect(await git(ws, 'rev-parse', 'HEAD')).toBe(await git(ws, 'rev-parse', 'origin/main'));
    expect(await git(join(ws, 'libs', 'lib'), 'symbolic-ref', '--short', 'HEAD')).toBe(BRANCH);
    expect(await git(join(ws, 'libs', 'lib'), 'config', 'remote.origin.pushurl')).toBe(deadPushUrl('lib'));
    // Only a repo that pushes through the proxy negotiates its pushes (VM-2959, VM-3080).
    expect(await git(ws, 'config', '--local', 'remote.origin.pushurl')).toBe(pushurl);
    expect(await git(ws, 'config', '--local', 'push.negotiate')).toBe('true');
    await expect(git(join(ws, 'libs', 'lib'), 'config', '--local', 'push.negotiate')).rejects.toThrow();
    // The reference repo is detached at its branch.
    await expect(git(join(ws, 'docs'), 'symbolic-ref', 'HEAD')).rejects.toThrow();
    expect(await readFile(join(ws, 'docs', 'GUIDE.md'), 'utf8')).toBe('guide\n');
    // Nested repos are excluded from the workspace; no alternates, no borrowed objects.
    expect(await git(ws, 'status', '--porcelain')).toBe('');
    for (const d of [ws, join(ws, 'libs', 'lib'), join(ws, 'docs')]) {
      expect(existsSync(join(d, '.git', 'objects', 'info', 'alternates'))).toBe(false);
    }
    // The remote is the record URL (the session config rewrites it), never one carrying the token.
    expect(await git(ws, 'remote', 'get-url', 'origin')).toBe(REMOTE('shop-code'));
  });

  it('sees a commit pushed just before the start, and fetch and merge-base work in the clone', async () => {
    const gitconfig = await sessionConfig(['shop-code']);
    const { commit } = await stand.seeder.commitFiles({
      repo: 'shop-code',
      files: [{ path: 'NEW.md', content: 'just pushed\n' }],
      message: 'pushed right before the run',
    });
    const res = await cloneStep(
      { version: 1, branch: BRANCH, repos: [repo('shop-code', { role: 'workspace', dir: ws })] },
      gitEnv(gitconfig),
    );
    expect(res.code).toBe(0);
    expect(await git(ws, 'rev-parse', 'HEAD')).toBe(commit);
    expect(await readFile(join(ws, 'NEW.md'), 'utf8')).toBe('just pushed\n');
    // Later pushes reach the run with a plain fetch (credentials from the env, through the proxy).
    const { commit: later } = await stand.seeder.commitFiles({
      repo: 'shop-code',
      files: [{ path: 'LATER.md', content: 'later\n' }],
      message: 'later',
    });
    await run('git', ['-C', ws, 'fetch', '--quiet', 'origin'], { env: gitEnv(gitconfig) });
    expect(await git(ws, 'rev-parse', 'origin/main')).toBe(later);
    expect(await git(ws, 'merge-base', 'HEAD', 'origin/main')).toBe(commit);
  });

  it('continues a session branch an earlier session pushed, starts at a named commit, leaves an empty remote unborn', async () => {
    const gitconfig = await sessionConfig(['shop-code', 'shop-lib', 'shop-empty', 'shop-docs']);
    const { commit: earlier } = await stand.seeder.commitFiles({
      repo: 'shop-code',
      branch: BRANCH,
      files: [{ path: 'WIP.md', content: 'wip\n' }],
      message: 'earlier session',
    });
    const { commit: first } = await stand.seeder.commitFiles({
      repo: 'shop-lib',
      files: [{ path: 'A.md', content: 'a\n' }],
      message: 'a',
    });
    await stand.seeder.commitFiles({ repo: 'shop-lib', files: [{ path: 'B.md', content: 'b\n' }], message: 'b' });
    await run('git', ['-C', stand.seeder.repoDir('shop-empty'), 'update-ref', '-d', 'refs/heads/main']);
    await run('git', ['-C', stand.seeder.repoDir('shop-docs'), 'update-ref', '-d', 'refs/heads/main']);
    const res = await cloneStep(
      {
        version: 1,
        branch: BRANCH,
        repos: [
          repo('shop-code', { role: 'workspace', dir: ws }),
          repo('shop-lib', { start: { commit: first! } }),
          repo('shop-empty'),
          repo('shop-docs', { role: 'reference' }),
        ],
      },
      gitEnv(gitconfig),
    );
    expect(res.code).toBe(0);
    expect(await git(ws, 'rev-parse', 'HEAD')).toBe(earlier);
    expect(await git(join(ws, 'shop-lib'), 'rev-parse', 'HEAD')).toBe(first);
    expect(await git(join(ws, 'shop-empty'), 'symbolic-ref', 'HEAD')).toBe(`refs/heads/${BRANCH}`);
    await expect(git(join(ws, 'shop-empty'), 'rev-parse', '--verify', 'HEAD')).rejects.toThrow();
    const events = res.stderr.split('\n').map(parseCloneLine);
    const warnings = events.filter((e) => e?.kind === 'warning').map((e) => (e as { text: string }).text);
    expect(warnings).toEqual([
      'shop-empty: the remote has no main branch yet (empty repo); the session starts on a new branch without history and the merge creates main',
      'shop-docs: reference branch main does not exist on the remote; shop-docs is empty in this session',
    ]);
    const docs = events.find((e) => e?.kind === 'repo' && e.repo.name === 'shop-docs');
    expect(docs).toMatchObject({ repo: { missing: true } });
  });

  it('keeps the repos of a resumed session', async () => {
    const gitconfig = await sessionConfig(['shop-code']);
    const plan: ClonePlan = { version: 1, branch: BRANCH, repos: [repo('shop-code', { role: 'workspace', dir: ws })] };
    expect((await cloneStep(plan, gitEnv(gitconfig))).code).toBe(0);
    await writeFile(join(ws, 'work.txt'), 'uncommitted work\n');
    const again = await cloneStep(plan, gitEnv(gitconfig, 'revoked-token'));
    expect(again.code).toBe(0);
    expect(again.stderr).toContain('vibem: clone: repo {"name":"shop-code","kept":true}');
    expect(await readFile(join(ws, 'work.txt'), 'utf8')).toBe('uncommitted work\n');
  });

  it('fails with the git error and a fix hint when the token is refused, and never writes the token anywhere', async () => {
    const gitconfig = await sessionConfig(['shop-code']);
    const res = await cloneStep(
      { version: 1, branch: BRANCH, repos: [repo('shop-code', { role: 'workspace', dir: ws })] },
      gitEnv(gitconfig, 'vgr_not-a-live-token'),
    );
    expect(res.code).toBe(CLONE_FAILED_EXIT);
    const failed = res.stderr
      .split('\n')
      .map(parseCloneLine)
      .find((e) => e?.kind === 'failed');
    expect(failed).toMatchObject({ kind: 'failed', repo: 'shop-code' });
    expect((failed as { hint: string }).hint).toContain("The run's git read token was refused");
    expect(res.stderr).not.toContain('vgr_not-a-live-token');

    // A good clone: the live token is in no file of the session and not in the step's output.
    await rm(ws, { recursive: true, force: true });
    await mkdir(ws);
    const ok = await cloneStep(
      { version: 1, branch: BRANCH, repos: [repo('shop-code', { role: 'workspace', dir: ws })] },
      gitEnv(gitconfig),
    );
    expect(ok.code).toBe(0);
    expect(ok.stderr).not.toContain(token);
    const files = await readdir(join(tmp, 'session'), { recursive: true });
    for (const f of files) {
      const p = join(tmp, 'session', f);
      const body = await readFile(p).catch(() => undefined);
      if (body) expect(body.includes(token), `${f} holds the token`).toBe(false);
    }
  });

  it('fails clearly on an unknown repo and on an unreadable plan', async () => {
    const gitconfig = await sessionConfig(['shop-code', 'nope']);
    const res = await cloneStep(
      { version: 1, branch: BRANCH, repos: [repo('nope', { role: 'workspace', dir: ws })] },
      gitEnv(gitconfig),
    );
    expect(res.code).toBe(CLONE_FAILED_EXIT);
    const failed = res.stderr
      .split('\n')
      .map(parseCloneLine)
      .find((e) => e?.kind === 'failed');
    expect((failed as { hint: string }).hint).toContain('The remote does not have this repo');
    await writeFile(join(meta, 'bad.json'), '{');
    const bad = await run(process.execPath, [SCRIPT, join(meta, 'bad.json')]).catch(
      (e: { code: number; stderr: string }) => e,
    );
    expect((bad as { code: number }).code).toBe(CLONE_FAILED_EXIT);
    expect((bad as { stderr: string }).stderr).toContain('unreadable clone plan');
  });
});

/**
 * A relay in front of the proxy that stalls (VM-1560): `refs` never answers the ref advertisement, `pack` forwards
 * the pack response into the pack data and then sends nothing more, keeping the connection open.
 */
async function stallingRelay(mode: 'refs' | 'pack'): Promise<{ url: string; close(): Promise<void> }> {
  const target = new URL(stand.proxyUrl);
  const sockets = new Set<Socket>();
  let server!: Server;
  const port = await listenOnTestPort(
    (p) =>
      new Promise<void>((resolve, reject) => {
        server = createServer((req, res) => {
          if (mode === 'refs' && req.method === 'GET') return; // never answers
          const up = httpRequest(
            {
              host: target.hostname,
              port: target.port,
              method: req.method,
              path: req.url,
              headers: { ...req.headers, host: target.host },
            },
            (ures) => {
              res.writeHead(ures.statusCode ?? 502, ures.headers);
              if (mode === 'pack' && req.method === 'POST') {
                let stalled = false;
                ures.on('data', (c: Buffer) => {
                  if (stalled) return;
                  const at = c.indexOf('PACK');
                  if (at >= 0) {
                    stalled = true;
                    // The pack header and a little data: git starts receiving objects, then nothing more comes.
                    res.write(c.subarray(0, Math.min(c.length - 1, at + 64)));
                  } else res.write(c);
                });
                // The ref listing (protocol v2's first POST) passes whole.
                ures.on('end', () => !stalled && res.end());
                return;
              }
              ures.pipe(res);
            },
          );
          req.pipe(up);
        });
        server.on('connection', (s) => {
          sockets.add(s);
          s.on('close', () => sockets.delete(s));
        });
        server.once('error', reject);
        server.listen(p, '127.0.0.1', () => resolve());
      }),
  );
  return {
    url: `http://127.0.0.1:${port}${target.pathname}`,
    close: () =>
      new Promise<void>((resolve) => {
        for (const s of sockets) s.destroy();
        server.close(() => resolve());
      }),
  };
}

describe('clone step stalls and concurrency (VM-1560)', () => {
  it.each([
    { mode: 'refs' as const, stage: 'ref listing' },
    { mode: 'pack' as const, stage: 'pack' },
  ])('a clone without progress fails after VIBEM_CLONE_STALL_S with the stage ($stage)', async ({ mode, stage }) => {
    // Enough objects that the server reports progress before the pack (its "Enumerating/Counting" lines).
    await stand.seeder.commitFiles({
      repo: 'shop-code',
      files: Array.from({ length: 40 }, (_, i) => ({ path: `f${i}.txt`, content: `file ${i}\n`.repeat(50) })),
      message: 'more files',
    });
    const relay = await stallingRelay(mode);
    try {
      const gitconfig = await sessionConfig(['shop-code'], relay.url);
      const t0 = Date.now();
      const res = await cloneStep(
        { version: 1, branch: BRANCH, repos: [repo('shop-code', { role: 'workspace', dir: ws })] },
        // No snapshot grace (VIBEM_CLONE_SNAPSHOT_S, default 5 s): nothing here takes one; the next test covers it.
        { ...gitEnv(gitconfig), VIBEM_CLONE_STALL_S: '2', VIBEM_CLONE_SNAPSHOT_S: '0' },
      );
      const ms = Date.now() - t0;
      expect(res.code).toBe(CLONE_FAILED_EXIT);
      const failed = res.stderr
        .split('\n')
        .map(parseCloneLine)
        .find((e) => e?.kind === 'failed') as { repo: string; error: string; hint: string } | undefined;
      expect(failed?.repo).toBe('shop-code');
      expect(failed?.error).toContain('git clone stalled: no progress for 2 s');
      expect(failed?.error, res.stderr).toContain(`(stage: ${stage})`);
      expect(failed?.hint).toContain('stopped making progress');
      // Fails fast: the stall timeout, not a hang until the run is killed.
      expect(ms).toBeLessThan(20_000);
    } finally {
      await relay.close();
    }
  });

  it("a stalled clone's snapshot shows git's remote helper with an established socket (VM-1569)", async () => {
    const relay = await stallingRelay('refs');
    try {
      const gitconfig = await sessionConfig(['shop-code'], relay.url);
      const path = await writeClonePlan(meta, {
        version: 1,
        branch: BRANCH,
        repos: [repo('shop-code', { role: 'workspace', dir: ws })],
      });
      // The host runner as the node runs it: streamed lines, the snapshot of the script's process tree.
      const runner = (req: { signal: AbortSignal; probe?: CloneProbe }, line: (t: string) => void) =>
        new Promise<number | null>((resolve) => {
          const child = spawn(process.execPath, [SCRIPT, path], {
            env: { ...gitEnv(gitconfig), VIBEM_CLONE_STALL_S: '1', VIBEM_CLONE_SNAPSHOT_S: '5' },
            stdio: ['ignore', 'pipe', 'pipe'],
            signal: req.signal,
          });
          req.probe!.snapshot = () => captureCloneSnapshot(hostSnapshotSource(child.pid!));
          const rl = createInterface({ input: child.stderr });
          rl.on('line', line);
          const read = new Promise((r) => rl.once('close', r));
          child.on('close', (code) => void read.then(() => resolve(code)));
          child.on('error', () => undefined);
        });
      const out: string[] = [];
      const logs: string[] = [];
      const code = await watchCloneStep(runner, {}, Date.now, (m) => logs.push(m))(
        { signal: new AbortController().signal },
        (t) => out.push(t),
      );
      expect(code).toBe(CLONE_FAILED_EXIT);
      expect(
        out.some((l) => parseCloneLine(l)?.kind === 'stall'),
        out.join('\n'),
      ).toBe(true);
      const failed = out.map(parseCloneLine).find((e) => e?.kind === 'failed') as
        { error: string; snapshot?: string } | undefined;
      expect(failed?.error).toContain('stalled: no progress for 1 s');
      expect(failed?.snapshot, logs.join('\n')).toMatch(/git's remote helper is running \(\S*git-remote-http\)/);
      expect(failed?.snapshot).toMatch(/[1-9]\d* established TCP connection/);
      const port = new URL(relay.url).port;
      expect(failed?.snapshot).toMatch(new RegExp(`→ 127\\.0\\.0\\.1:${port} ESTABLISHED`));
      // The step output the run shows (vibem run log --system) carries it.
      let output = '';
      const t = new CloneStepTracker((state, extra) => {
        if (state === 'failed') output = extra.output ?? '';
      });
      for (const l of out) t.feed(l);
      expect(output).toContain('Stall snapshot (taken by the node before the clone was stopped):');
    } finally {
      await relay.close();
    }
  });

  it('two concurrent clones of the same repo both finish, and a third right after them', async () => {
    const gitconfig = await sessionConfig(['shop-code']);
    const session = async (name: string) => {
      const dir = join(tmp, name);
      await mkdir(join(dir, 'meta'), { recursive: true });
      await mkdir(join(dir, 'ws'), { recursive: true });
      return dir;
    };
    const plan = (dir: string): ClonePlan => ({
      version: 1,
      branch: BRANCH,
      repos: [repo('shop-code', { role: 'workspace', dir: join(dir, 'ws') })],
    });
    const [a, b, c] = await Promise.all(['a', 'b', 'c'].map(session));
    const env = { ...gitEnv(gitconfig), VIBEM_CLONE_STALL_S: '30' };
    const both = await Promise.all([a!, b!].map((d) => cloneStep(plan(d), env, join(d, 'meta'))));
    const third = await cloneStep(plan(c!), env, join(c!, 'meta'));
    for (const [i, res] of [...both, third].entries()) {
      expect(res.code, `clone ${i}: ${res.stderr}`).toBe(0);
      expect(res.stderr).toMatch(/vibem: clone: ok \d+/);
    }
    const heads = await Promise.all([a!, b!, c!].map((d) => git(join(d, 'ws'), 'rev-parse', 'HEAD')));
    expect(new Set(heads).size).toBe(1);
  });
});

describe('clone step markers on the node (VM-951)', () => {
  it('a marker counts only at the start of a line or after git progress with a carriage return (VM-2003)', () => {
    expect(parseCloneLine('Receiving objects: 100% (3/3)\rvibem: clone: ok 12')).toEqual({ kind: 'ok', ms: 12 });
    expect(parseCloneLine('vibem: clone: ok 12\r')).toEqual({ kind: 'ok', ms: 12 });
    // Quoted in a tool result or the agent's text (a JSON stream line), or after other text: not a marker.
    expect(parseCloneLine('{"type":"result","result":"prints vibem: clone: ok 1500"}')).toBeUndefined();
    expect(parseCloneLine("        'vibem: clone: started 1 repo(s)',")).toBeUndefined();
    expect(parseCloneLine('note: vibem: clone: warning x')).toBeUndefined();
    expect(cloneMarkerAt('{"a":"vibem: clone: ok 1"}')).toBe(-1);
  });

  it('parses every marker and ignores other lines', () => {
    expect(parseCloneLine('{"type":"result"}')).toBeUndefined();
    expect(parseCloneLine('vibem: clone: started 2 repo(s)')).toEqual({ kind: 'started', repos: 2 });
    expect(parseCloneLine('vibem: clone: repo {"name":"ws","base":"abc","ms":12}')).toEqual({
      kind: 'repo',
      repo: { name: 'ws', base: 'abc', ms: 12 },
    });
    expect(parseCloneLine('vibem: clone: ok 1500')).toEqual({ kind: 'ok', ms: 1500 });
    expect(parseCloneLine('vibem: clone: failed 30 {"repo":"ws","error":"boom","hint":"fix it"}')).toEqual({
      kind: 'failed',
      ms: 30,
      repo: 'ws',
      error: 'boom',
      hint: 'fix it',
    });
    expect(parseCloneLine('vibem: clone: progress {"repo":"ws","stage":"pack"}')).toEqual({
      kind: 'progress',
      repo: 'ws',
      stage: 'pack',
    });
    expect(parseCloneLine('vibem: clone: repo {broken')).toBeUndefined();
  });

  it('reports the workspace step with duration and remembers a failure as the run reason', () => {
    const reports: { state: string; detail?: string; output?: string; ms?: number }[] = [];
    const t = new CloneStepTracker((state, extra) => reports.push({ state, ...extra }));
    expect(t.feed('vibem: clone: started 2 repo(s)')).toBe(true);
    expect(t.feed('vibem: clone: repo {"name":"workspace","base":"a","ms":2100}')).toBe(true);
    expect(t.feed('vibem: clone: repo {"name":"internal","kept":true}')).toBe(true);
    expect(t.feed('vibem: clone: warning docs: reference branch main does not exist')).toBe(true);
    expect(t.feed('vibem: clone: ok 2400')).toBe(true);
    expect(t.feed('{"type":"assistant"}')).toBe(false);
    expect(reports).toEqual([
      { state: 'started', detail: 'cloning 2 repo(s) in the container' },
      {
        state: 'warn',
        detail: 'cloned workspace (2.1 s); kept internal',
        ms: 2400,
        output: 'docs: reference branch main does not exist',
      },
    ]);
    expect(t.failure).toBeUndefined();
    const f = new CloneStepTracker((state, extra) => reports.push({ state, ...extra }));
    f.feed('vibem: clone: failed 800 {"repo":"workspace","error":"HTTP 403","hint":"check the token"}');
    expect(f.failure).toBe('clone failed (workspace): HTTP 403');
    expect(reports.at(-1)).toEqual({
      state: 'failed',
      detail: 'clone failed (workspace): HTTP 403',
      output: 'HTTP 403\ncheck the token',
      ms: 800,
    });
  });
});

describe("the node's no-progress backstop of the clone step (VM-1560)", () => {
  /** A clone step that prints `lines` and then waits until it is stopped (a hung clone), exiting like a stop. */
  const hanging =
    (lines: string[]) =>
    (req: { signal: AbortSignal }, line: (t: string) => void): Promise<number | null> => {
      for (const l of lines) line(l);
      return new Promise((resolve) => req.signal.addEventListener('abort', () => resolve(143), { once: true }));
    };
  const failedOf = (out: string[]) =>
    out.map(parseCloneLine).find((e) => e?.kind === 'failed') as { repo: string | null; error: string } | undefined;

  it('a step that never starts is stopped after startMs with the reason', async () => {
    const out: string[] = [];
    const step = watchCloneStep(hanging([]), { startMs: 30 });
    const code = await step({ signal: new AbortController().signal }, (t) => out.push(t));
    expect(code).toBe(CLONE_FAILED_EXIT);
    expect(failedOf(out)?.error).toMatch(/the clone step did not start: no output for 0 s/);
  });

  it('a step silent after a progress marker is stopped after idleMs, naming the repo and stage', async () => {
    const out: string[] = [];
    const step = watchCloneStep(
      hanging(['vibem: clone: started 1 repo(s)', 'vibem: clone: progress {"repo":"workspace","stage":"pack"}']),
      { startMs: 10_000, idleMs: 40, legacyIdleMs: 10_000 },
    );
    const t0 = Date.now();
    const code = await step({ signal: new AbortController().signal }, (t) => out.push(t));
    expect(Date.now() - t0).toBeLessThan(5000);
    expect(code).toBe(CLONE_FAILED_EXIT);
    const failed = failedOf(out);
    expect(failed?.repo).toBe('workspace');
    expect(failed?.error).toMatch(/no progress for 0 s \(workspace, stage: pack\); stopped/);
    // The tracker turns it into the run's reason.
    const t = new CloneStepTracker(() => undefined);
    for (const l of out) t.feed(l);
    expect(t.failure).toMatch(/^clone failed \(workspace\): the clone step made no progress/);
  });

  it('an image without progress markers gets the long legacy limit; a finished step and a caller stop pass through', async () => {
    // Started, no progress markers: idleMs does not apply.
    const out: string[] = [];
    const ctl = new AbortController();
    const step = watchCloneStep(hanging(['vibem: clone: started 1 repo(s)']), {
      startMs: 10_000,
      idleMs: 20,
      legacyIdleMs: 10_000,
    });
    const pending = step({ signal: ctl.signal }, (t) => out.push(t));
    await new Promise((r) => setTimeout(r, 120));
    ctl.abort(new Error('run stopped'));
    // The caller's stop is not a stall: the step's own exit code, no synthetic marker.
    expect(await pending).toBe(143);
    expect(failedOf(out)).toBeUndefined();
    // A step that finishes is untouched.
    const done: string[] = [];
    const ok = watchCloneStep((_req, line) => {
      line('vibem: clone: started 1 repo(s)');
      line('vibem: clone: ok 5');
      return Promise.resolve(0);
    });
    expect(await ok({ signal: new AbortController().signal }, (t) => done.push(t))).toBe(0);
    expect(done).toEqual(['vibem: clone: started 1 repo(s)', 'vibem: clone: ok 5']);
  });
});

describe('the stall snapshot in the backstop (VM-1569)', () => {
  /** A hung step whose probe records whether it was stopped before the snapshot ran. */
  const hungWithProbe =
    (lines: string[], snapshot: (stopped: boolean) => Promise<string>) =>
    (req: { signal: AbortSignal; probe?: CloneProbe }, line: (t: string) => void): Promise<number | null> => {
      req.probe!.snapshot = () => snapshot(req.signal.aborted);
      for (const l of lines) line(l);
      return new Promise((resolve) => req.signal.addEventListener('abort', () => resolve(143), { once: true }));
    };
  const failedOf = (out: string[]) =>
    out.map(parseCloneLine).find((e) => e?.kind === 'failed') as
      { repo: string | null; error: string; snapshot?: string } | undefined;
  const PROGRESS = ['vibem: clone: started 1 repo(s)', 'vibem: clone: progress {"repo":"workspace","stage":"pack"}'];

  it('the backstop takes the snapshot before it stops the step; the step output carries it', async () => {
    const seen: boolean[] = [];
    const out: string[] = [];
    const step = watchCloneStep(
      hungWithProbe(PROGRESS, (stopped) => {
        seen.push(stopped);
        return Promise.resolve('Stall snapshot: git-remote-https ESTABLISHED');
      }),
      { idleMs: 30 },
    );
    expect(await step({ signal: new AbortController().signal }, (t) => out.push(t))).toBe(CLONE_FAILED_EXIT);
    expect(seen).toEqual([false]);
    expect(failedOf(out)?.snapshot).toBe('Stall snapshot: git-remote-https ESTABLISHED');
    let output = '';
    const t = new CloneStepTracker((state, extra) => {
      if (state === 'failed') output = extra.output ?? '';
    });
    for (const l of out) t.feed(l);
    expect(output.split('\n')).toEqual([
      expect.stringMatching(/made no progress/),
      expect.stringMatching(/^The clone stalled/),
      'Stall snapshot: git-remote-https ESTABLISHED',
    ]);
  });

  it("the script's stall marker: its own failed marker waits for the snapshot and carries it", async () => {
    const out: string[] = [];
    let release!: () => void;
    const step = watchCloneStep((req: { signal: AbortSignal; probe?: CloneProbe }, line) => {
      req.probe!.snapshot = () => new Promise((r) => (release = () => r('snap: sh in read')));
      line(PROGRESS[0]!);
      line('vibem: clone: stall {"repo":"workspace","stage":"ref listing"}');
      line('vibem: clone: failed 1200 {"repo":"workspace","error":"git clone stalled","hint":"retry"}');
      setTimeout(() => release(), 20);
      return Promise.resolve(CLONE_FAILED_EXIT);
    });
    expect(await step({ signal: new AbortController().signal }, (t) => out.push(t))).toBe(CLONE_FAILED_EXIT);
    expect(out.filter((l) => parseCloneLine(l)?.kind === 'failed')).toHaveLength(1);
    expect(failedOf(out)).toMatchObject({
      repo: 'workspace',
      error: 'git clone stalled',
      snapshot: 'snap: sh in read',
    });
    // The marker is not part of the transcript.
    expect(new CloneStepTracker(() => undefined).feed(out[1]!)).toBe(true);
  });

  it('a failing or hanging capture only logs: the stall is reported and stopped as before', async () => {
    for (const snapshot of [
      () => Promise.reject(new Error('docker: 500')),
      () => new Promise<string>(() => undefined),
    ]) {
      const out: string[] = [];
      const logs: string[] = [];
      const step = watchCloneStep(hungWithProbe(PROGRESS, snapshot), { idleMs: 20, snapshotMs: 10 }, Date.now, (m) =>
        logs.push(m),
      );
      const t0 = Date.now();
      expect(await step({ signal: new AbortController().signal }, (t) => out.push(t))).toBe(CLONE_FAILED_EXIT);
      expect(Date.now() - t0).toBeLessThan(3000);
      expect(failedOf(out)?.error).toMatch(/made no progress/);
      expect(failedOf(out)?.snapshot).toBeUndefined();
      expect(logs).toEqual([expect.stringMatching(/clone stall snapshot( failed: docker: 500|: no answer within)/)]);
    }
  });
});

describe('cloneExitReason (VM-1568)', () => {
  it('names a stop from outside for 143/137 instead of a remote problem; other codes as before', () => {
    expect(cloneExitReason(143, [])).toMatch(
      /stopped from outside the clone step \(exit 143, SIGTERM\).*orphan auto-stop/,
    );
    expect(cloneExitReason(143, [])).not.toMatch(/out-of-memory/);
    expect(cloneExitReason(137, ['a', 'b'])).toMatch(
      /SIGKILL.*out-of-memory killer; not a remote or credential error: a \| b$/,
    );
    expect(cloneExitReason(128, ['fatal: x'])).toBe('clone failed: the clone step exited with 128: fatal: x');
    expect(cloneExitReason(null, [])).toBe('clone failed: the clone step exited with a signal');
  });
});
