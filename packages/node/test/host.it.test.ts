// Host runtime against the real systemd of the node (task 466): run by scripts/host-it.sh (needs root or `sudo -n`).
// Units are named vibem-run-it-*; small memory limits; everything is stopped and reset afterwards.
import { spawnSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync, chmodSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createServer } from 'node:https';
import { afterAll, describe, expect, it } from 'vitest';
import { NodeTls } from '../../master/src/tls/node-tls.js';
import { listenOnTestPort } from '../../master/test/ports.js';
import { HostRuntime, hostCommands, type HostCommands } from '../src/host/runtime.js';
import { HostSetups } from '../src/host/setup.js';
import { localGitVersion, readProxyBase } from '../src/master-tls.js';
import { RUN_MASTER_CA_PATH } from '../src/runs.js';
import { WorkspaceManager, sessionGitConfig } from '../src/workspace.js';
import { gitSeeds } from './git-seeds.js';
import { startHttpGit, type HttpGitServer } from './http-git.js';
import { Containers, PROJECT, RUN, branch, recorder, repo, salvageCreds, until, world } from './run-harness.js';

const enabled = process.env.VIBEM_IT_HOST === '1';
const sudo = typeof process.getuid === 'function' && process.getuid() !== 0;
const root = mkdtempSync(join(tmpdir(), 'vibem-host-it-'));
chmodSync(root, 0o755);
const commands = hostCommands({ sudo });
const rt = new HostRuntime({ stateDir: join(root, 'state'), commands });
const uid = process.env.VIBEM_IT_HOST_UID ?? '1000';

afterAll(async () => {
  await rt.reapOrphans(new Set());
  // Dirs handed to the run user (chownRw) are not ours any more.
  await commands.run(['rm', '-rf', root]);
  rmSync(root, { recursive: true, force: true });
});

async function lines(h: { output(): AsyncIterable<string> }): Promise<string[]> {
  const out: string[] = [];
  for await (const l of h.output()) out.push(l);
  return out;
}

describe.skipIf(!enabled)('host runtime on systemd (task 466)', () => {
  it('runs as the user with binds, files, env, secrets and stdin; limits show in systemctl', async () => {
    const tools = join(root, 'tools');
    mkdirSync(tools);
    writeFileSync(join(tools, 'hello.txt'), 'from the data dir\n');
    const ws = join(root, 'ws');
    mkdirSync(ws);
    chmodSync(ws, 0o777);
    const h = await rt.start({
      runId: 'it-basic',
      argv: [
        'sh',
        '-c',
        'id -u; pwd; cat /vibem/tools/hello.txt /tmp/vibem-it.json; echo "$PLAIN $TOKEN $HOME"; read x; echo "in:$x"; ' +
          'touch "$PWD/written" && echo wrote; sudo -n true 2>/dev/null && echo SUDO || echo nosudo; sleep 1',
      ],
      env: { PLAIN: 'plain' },
      secretEnv: { TOKEN: 'tok-123' },
      cwd: ws,
      stdin: 'hello\n',
      files: { '/tmp/vibem-it.json': '{"it":true}\n' },
      mounts: [
        { source: tools, target: '/vibem/tools', readonly: true },
        { source: ws, target: ws, readonly: false },
      ],
      user: `${uid}:${uid}`,
      limits: { memoryMb: 128, cpus: 0.5, pids: 64 },
    });
    // While it runs: the unit and its limits.
    const show = spawnSync(
      'systemctl',
      [
        'show',
        `${h.id}.service`,
        '-p',
        'MemoryMax',
        '-p',
        'MemorySwapMax',
        '-p',
        'CPUQuotaPerSecUSec',
        '-p',
        'TasksMax',
      ],
      { encoding: 'utf8' },
    ).stdout;
    expect(show).toContain(`MemoryMax=${128 * 1024 * 1024}`);
    expect(show).toContain('MemorySwapMax=0');
    expect(show).toContain('CPUQuotaPerSecUSec=500ms');
    expect(show).toContain('TasksMax=64');
    const out = await lines(h);
    expect(out).toEqual(
      expect.arrayContaining([
        uid,
        ws,
        'from the data dir',
        '{"it":true}',
        'plain tok-123 /home/vibem',
        'in:hello',
        'wrote',
        'nosudo',
      ]),
    );
    expect(await h.wait()).toEqual({ exitCode: 0, killed: false });
  });

  it("git reaches the master's read proxy over TLS as vibem-master via curloptResolve (VM-660)", async () => {
    // A stand-in for the master on loopback: HTTPS with a certificate of the internal CA naming only vibem-master and
    // localhost, 401 for every git request (the proxy without a token).
    const m = new NodeTls({ dir: join(root, 'tls'), local: () => ({ dns: ['localhost'], ips: [] }) }).ensure();
    const requests: string[] = [];
    const server = createServer({ cert: m.serverCert, key: m.serverKey }, (req, res) => {
      requests.push(req.url ?? '');
      res.writeHead(401, { 'www-authenticate': 'Basic realm="vibem"' }).end('token needed\n');
    });
    const port = await listenOnTestPort(
      (p) =>
        new Promise<void>((resolve, reject) => {
          server.once('error', reject);
          server.listen(p, '127.0.0.1', () => resolve());
        }),
    );
    try {
      const base = await readProxyBase({
        masterUrl: `https://127.0.0.1:${port}`,
        ca: m.caCert,
        restricted: false,
        host: true,
        certNames: async () => ['localhost', 'vibem-master'],
        resolve: async () => null,
        gitVersion: localGitVersion,
      });
      expect(base.tls?.resolve).toBe(`vibem-master:${port}:127.0.0.1`);
      const config = sessionGitConfig(
        '/bin/true',
        [],
        [],
        [{ remote: 'https://git.example/o/code.git', proxy: `${base.base}/git-proxy/code.git` }],
        { url: `${base.base}/git-proxy/`, caFile: RUN_MASTER_CA_PATH, resolve: base.tls!.resolve! },
      );
      const h = await rt.start({
        runId: 'it-proxy-tls',
        argv: ['sh', '-c', 'git ls-remote https://git.example/o/code.git 2>&1; echo "rc=$?"'],
        env: { GIT_CONFIG_GLOBAL: '/tmp/vibem-it-gitconfig', GIT_TERMINAL_PROMPT: '0' },
        cwd: '/',
        files: { [RUN_MASTER_CA_PATH]: m.caCert, '/tmp/vibem-it-gitconfig': config },
        user: `${uid}:${uid}`,
        limits: { memoryMb: 128, pids: 64 },
      });
      const out = (await lines(h)).join('\n');
      await h.wait();
      // TLS held with the host name checked; the 401 made git want a password it may not ask for.
      expect(out).not.toMatch(/SSL|certificate|subject name|resolve/i);
      expect(out).toMatch(/terminal prompts disabled|could not read Username|Authentication failed/i);
      expect(requests).toContain('/git-proxy/code.git/info/refs?service=git-upload-pack');
    } finally {
      await new Promise((r) => server.close(r));
    }
  });

  it('hands a read-write mount to the run user and puts the push-denied helper on PATH (task 468)', async () => {
    const owned = new HostRuntime({ stateDir: join(root, 'state2'), commands, chownRw: true });
    const ws = join(root, 'ws-owned');
    mkdirSync(ws);
    writeFileSync(join(ws, 'mine.txt'), 'node file\n');
    const h = await owned.start({
      runId: 'it-chown',
      argv: [
        'sh',
        '-c',
        'echo more >> mine.txt && echo appended; command -v git-remote-vibem-push-denied; ' +
          'git-remote-vibem-push-denied origin vibem-push-denied://infra/x; echo "rc=$?"',
      ],
      env: {},
      cwd: ws,
      mounts: [{ source: ws, target: ws, readonly: false }],
      user: `${uid}:${uid}`,
    });
    const out = await lines(h);
    expect(out).toEqual(
      expect.arrayContaining([
        'appended',
        '/vibem/bin/git-remote-vibem-push-denied',
        expect.stringContaining("pushing 'infra' is not allowed"),
        'rc=128',
      ]),
    );
    expect((await h.wait()).exitCode).toBe(0);
  });

  it('a unit outlives its node process and a new runtime re-adopts it: output after the cursor, input again (VM-1673)', async () => {
    // The first node process: once "dead" its calls never answer (its handle neither cleans up nor reads on).
    let dead = false;
    const dying: HostCommands = {
      spawn: (argv) => commands.spawn(argv),
      run: (argv) => (dead ? new Promise<never>(() => undefined) : commands.run(argv)),
    };
    const first = new HostRuntime({ stateDir: join(root, 'state'), commands: dying });
    const h = await first.start({
      runId: 'it-adopt',
      argv: ['sh', '-c', 'read a; echo "got:$a"; read b; echo "got:$b"; echo done; exit 4'],
      env: {},
      cwd: '/',
      user: `${uid}:${uid}`,
      stdin: 'one\n',
      stdinOpen: true,
    });
    const it = h.output()[Symbol.asyncIterator]();
    expect((await it.next()).value).toBe('got:one');
    const cursor = h.cursor!();
    dead = true;
    (h as unknown as { input: { detach(): void } }).input.detach();
    const second = new HostRuntime({ stateDir: join(root, 'state'), commands });
    expect((await second.list()).find((u) => u.runId === 'it-adopt')?.state).toBe('running');
    const again = await second.adopt(h.id, { cursor });
    expect(again.running).toBe(true);
    expect(again.write!('two\n')).toBe(true);
    expect(await lines(again)).toEqual(['got:two', 'done']);
    expect(await again.wait()).toMatchObject({ exitCode: 4, killed: false });
  });

  it('a systemd reload keeps the unit readable, with its limits and its OOMPolicy (VM-2889)', async () => {
    const h = await rt.start({
      runId: 'it-reload',
      argv: ['sh', '-c', 'echo "$1"; read x; echo "got:$x"; exit 3', 'x', '$HOME 100% %n [ x'],
      env: { MULTI: 'a\n[b\n%n $X' },
      cwd: '/',
      user: `${uid}:${uid}`,
      stdinOpen: true,
      limits: { memoryMb: 64, cpus: 0.5, pids: 48 },
    });
    const show = async () =>
      (
        await commands.run([
          'systemctl',
          'show',
          `${h.id}.service`,
          '--property=LoadState,MemoryMax,MemorySwapMax,TasksMax,CPUQuotaPerSecUSec,OOMPolicy',
        ])
      ).stdout;
    const before = await show();
    expect(before).toContain('LoadState=loaded');
    expect(before).toContain(`MemoryMax=${64 * 1024 * 1024}`);
    expect((await commands.run(['systemctl', 'daemon-reload'])).code).toBe(0);
    expect(await show()).toBe(before);
    h.write!('on\n');
    expect(await lines(h)).toEqual(['$HOME 100% %n [ x', 'got:on']);
    expect((await h.wait()).exitCode).toBe(3);
  });

  it('a lost host run without Docker: its uncommitted work is committed by the run user and pushed (VM-2897)', async () => {
    const w = await world();
    chmodSync(w.tmp, 0o755); // only the data dir below is closed to the run user
    const remotes = join(w.tmp, 'remotes');
    mkdirSync(remotes);
    const seeds = gitSeeds();
    seeds.copy(remotes, 'ws', { 'README.md': 'seed\n' });
    const auth = { username: salvageCreds.VIBEM_GIT_USER, password: salvageCreds.VIBEM_GIT_PUSH_TOKEN };
    let server!: HttpGitServer;
    await listenOnTestPort(async (p) => {
      server = await startHttpGit(remotes, p, auth);
    });
    try {
      // As a node has it: the run user cannot enter the data dir, the checkout is handed over for the unit.
      const closedDir = join(w.tmp, 'node-data');
      mkdirSync(closedDir, { mode: 0o700 });
      const host = new HostRuntime({
        stateDir: join(closedDir, 'host'),
        commands,
        chownRw: true,
        ...(sudo ? {} : { closedDir }),
      });
      const units: string[] = [];
      const start = host.start.bind(host);
      host.start = async (spec) => {
        const h = await start(spec);
        units.push(h.id);
        return h;
      };
      const workspace = new WorkspaceManager(join(closedDir, 'workspaces'), undefined, { protocols: ['http'] });
      const repos = [{ ...repo, remote: `${server.url}/ws.git` }];
      const ws = await workspace.prepare({
        projectSlug: 'alpha',
        sessionId: RUN,
        branch,
        repos,
        credentials: { username: auth.username, token: auth.password, origin: server.url },
      });
      writeFileSync(join(ws.dir, 'left.txt'), 'not committed yet\n');
      mkdirSync(join(w.tmp, 'run-state'), { recursive: true });
      const lost = { id: RUN, project_id: PROJECT, project_slug: 'alpha', branch, repos, memory_mb: 512, host: true };
      writeFileSync(w.stateFile(), JSON.stringify({ run: lost, ws }));
      const docker = new Containers();
      const refuse = () => Promise.reject(new Error('connect ENOENT /var/run/docker.sock'));
      Object.assign(docker, { start: refuse, list: refuse });
      const logs: string[] = [];
      const ex = w.executor(docker, {
        hostRuntime: host,
        hostRunUser: `${uid}:${uid}`,
        workspace: workspace as never,
        cleanUpRetry: { every: 5, tries: 1 },
        log: (m) => logs.push(m),
      });
      const rec = recorder({
        requestSecrets: () => Promise.resolve({ ...salvageCreds, VIBEM_GIT_ORIGIN: server.url }),
      });
      ex.attach(rec.channel);
      await ex.reapOrphans();
      await until(() => rec.salvaged.length > 0, 30_000, `salvage reported: ${logs.join('\n')}`).catch((e: Error) => {
        throw new Error(`${e.message}\n${logs.join('\n')}`);
      });
      expect(rec.salvaged, logs.join('\n')).toMatchObject([{ pushed: [{ branch }], errors: [] }]);
      const git = (...args: string[]) =>
        spawnSync('git', ['--git-dir', join(remotes, 'ws.git'), ...args], { encoding: 'utf8' }).stdout.trim();
      expect(git('show', `${branch}:left.txt`)).toBe('not committed yet');
      expect(git('log', '-1', '--format=%s', branch)).toContain(`WIP from lost run ${RUN}`);
      // Its unit has a name of its own and is gone.
      expect(units).toEqual([`vibem-run-${RUN.toLowerCase()}-commit`]);
      expect((await commands.run(['systemctl', 'is-active', `${units[0]}.service`])).stdout.trim()).toBe('inactive');
    } finally {
      await server.close();
      seeds.cleanup();
      // The checkout belongs to the run user now.
      await commands.run(['rm', '-rf', w.tmp]);
    }
  }, 60_000);

  it('runs as root when asked', async () => {
    const h = await rt.start({ runId: 'it-root', argv: ['id', '-u'], env: {}, cwd: '/', user: '0:0' });
    expect(await lines(h)).toContain('0');
    expect((await h.wait()).exitCode).toBe(0);
  });

  it('reports an OOM kill of the main process and of a child', async () => {
    const hog = 'a=[]\nwhile True: a.append(bytearray(10**6))';
    const main = await rt.start({
      runId: 'it-oom-main',
      argv: ['python3', '-c', hog],
      env: {},
      cwd: '/',
      user: `${uid}:${uid}`,
      limits: { memoryMb: 48 },
    });
    await lines(main);
    expect(await main.wait()).toMatchObject({ oom: true });
    const child = await rt.start({
      runId: 'it-oom-child',
      argv: ['sh', '-c', `python3 -c '${hog}'; echo "child $?"; exit 1`],
      env: {},
      cwd: '/',
      user: `${uid}:${uid}`,
      limits: { memoryMb: 48 },
    });
    expect(await lines(child)).toContain('child 137');
    expect(await child.wait()).toMatchObject({ exitCode: 1, oom: true });
  });

  it('stop interrupts, then kills; exec runs in the unit', async () => {
    const h = await rt.start({
      runId: 'it-stop',
      argv: ['sh', '-c', 'trap "" INT; sleep 30'],
      env: { MARK: 'm1' },
      cwd: '/',
      files: { '/tmp/inside.txt': 'inside' },
      user: `${uid}:${uid}`,
    });
    await new Promise((r) => setTimeout(r, 500));
    expect(await h.exec!(['sh', '-c', 'cat /tmp/inside.txt; echo " $MARK $(id -u)"'])).toBe(`inside m1 ${uid}\n`);
    const exit = await h.stop(500);
    expect(exit).toMatchObject({ killed: true, signal: 'SIGKILL' });
    expect(spawnSync('systemctl', ['is-active', `${h.id}.service`], { encoding: 'utf8' }).stdout.trim()).not.toBe(
      'active',
    );
  });

  it('a host setup script runs once as the run user, a node mount is bound read-only and kept owned (VM-33, VM-135)', async () => {
    const ws = join(root, 'ws-setup');
    mkdirSync(ws);
    chmodSync(ws, 0o777);
    const shared = join(root, 'shared');
    mkdirSync(shared);
    writeFileSync(join(shared, 'data.txt'), 'shared data\n');
    const setups = new HostSetups(join(root, 'setup-state'));
    const base = {
      runId: 'it-setup',
      argv: ['true'],
      env: {},
      cwd: ws,
      mounts: [
        { source: ws, target: ws, readonly: false },
        { source: shared, target: '/data/shared', readonly: true, keepOwner: true },
      ],
      user: `${uid}:${uid}`,
      limits: { memoryMb: 64, cpus: 0.5, pids: 32 },
    };
    const script = {
      script:
        'id -u\ncat /data/shared/data.txt\ntouch /data/shared/x 2>/dev/null && echo WRITABLE || echo readonly\ntouch "$PWD/setup-ran"\n',
      sha256: 'c'.repeat(64),
    };
    const first = await setups.ensure('01PIT', script, rt, base);
    expect(first).toMatchObject({ ran: true, ok: true });
    expect(first.tail!.split('\n')).toEqual([uid, 'shared data', 'readonly']);
    expect((await setups.ensure('01PIT', script, rt, base)).ran).toBe(false);
    const failed = await setups.ensure('01PIT', { script: 'echo boom; exit 3\n', sha256: 'd'.repeat(64) }, rt, base);
    expect(failed).toMatchObject({ ran: true, ok: false, exitCode: 3, tail: 'boom' });
  }, 60_000);

  it('the repo setup.sh runs as the run user and cannot escalate; the owner root setup runs as root (VM-35)', async () => {
    const ws = join(root, 'ws-repo-setup');
    mkdirSync(ws);
    chmodSync(ws, 0o777);
    const setups = new HostSetups(join(root, 'setup-state-35'));
    const base = {
      runId: 'it-setup35',
      argv: ['true'],
      env: {},
      cwd: ws,
      mounts: [{ source: ws, target: ws, readonly: false }],
      user: `${uid}:${uid}`,
      limits: { memoryMb: 64, cpus: 0.5, pids: 32 },
    };
    // Escalation attempts: sudo, su and a setuid binary all stay unprivileged (NoNewPrivileges), so `sh -e` fails.
    const escalate = {
      script:
        'id -u\n(sudo -n id -u || echo no-sudo) 2>/dev/null\n(su -c "id -u" root </dev/null || echo no-su) 2>/dev/null\n' +
        'sudo -n touch /root/vibem-it-escalated\n',
      sha256: 'e'.repeat(64),
    };
    const repo = await setups.ensure('01PIT35', escalate, rt, base, 'repo');
    expect(repo).toMatchObject({ ran: true, ok: false });
    expect(repo.tail!.split('\n').slice(0, 3)).toEqual([uid, 'no-sudo', 'no-su']);
    expect(spawnSync('test', ['-e', '/root/vibem-it-escalated']).status).not.toBe(0);
    const rootSetup = await setups.ensure(
      '01PIT35',
      { script: 'id -u\npwd\n', sha256: 'f'.repeat(64) },
      rt,
      base,
      'root',
    );
    expect(rootSetup).toMatchObject({ ran: true, ok: true });
    expect(rootSetup.tail!.split('\n')).toEqual(['0', '/']);
    expect((await setups.ensure('01POTHER', { script: 'id -u\n', sha256: 'f'.repeat(64) }, rt, base, 'root')).ran).toBe(
      false,
    );
  }, 60_000);

  it('full machine access (VM-36): the run user has passwordless sudo and starts a service; the drop-in goes with the unit', async () => {
    const svc = `vibem-run-it-fa-svc-${process.pid}`;
    const h = await rt.start({
      runId: 'it-full-access',
      argv: [
        'sh',
        '-c',
        `id -u; sudo -n id -u; sudo -n systemd-run --quiet --unit ${svc} -p MemoryMax=16M sleep 30 && ` +
          `sudo -n systemctl is-active ${svc}; sudo -n systemctl stop ${svc}`,
      ],
      env: {},
      cwd: '/tmp',
      user: `${uid}:${uid}`,
      limits: { memoryMb: 64, cpus: 0.5, pids: 32 },
      fullAccess: true,
    });
    const file = `/etc/sudoers.d/vibem-full-${h.id}`;
    const out = await lines(h);
    expect(await h.wait()).toMatchObject({ exitCode: 0 });
    expect(out.slice(0, 3)).toEqual([uid, '0', 'active']);
    // Gone with the unit: the mode leaves nothing behind on the host.
    expect((await commands.run(['test', '-e', file])).code).not.toBe(0);
    // Without the mode the same user cannot.
    const plain = await rt.start({
      runId: 'it-no-full-access',
      argv: ['sh', '-c', 'sudo -n id -u 2>/dev/null || echo nosudo'],
      env: {},
      cwd: '/tmp',
      user: `${uid}:${uid}`,
      limits: { memoryMb: 64, cpus: 0.5, pids: 32 },
    });
    expect(await lines(plain)).toEqual(['nosudo']);
    await plain.wait();
  }, 60_000);
});
