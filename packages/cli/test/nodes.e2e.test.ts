// CLI node commands (task 30): join token, a node that joins and heartbeats, visible in `vibem node ls|show`.
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { NodeAgent, joinMaster, nodeHello, type NodeAgentOptions } from '../../node/src/index.js';
import { main } from '../src/index.js';
import { fakeIO } from './io.js';
import { startTestMaster, type TestMaster } from './master.js';

let m: TestMaster;
beforeEach(async () => {
  m = await startTestMaster();
});
afterEach(async () => {
  await m.close();
});

async function vibem(argv: string[]) {
  const io = fakeIO({ env: { VIBEM_API: m.url, VIBEM_TOKEN: m.owner } });
  const code = await main(argv, io);
  return { code, out: io.stdout, err: io.stderr };
}

describe('vibem node', () => {
  it('token ls lists unused join tokens; token rm revokes one, and only join tokens (task VM-181)', async () => {
    const a = await vibem(['node', 'token', 'create', '--name', 'deck']);
    const b = await vibem(['node', 'token', 'create', '--name', 'spare']);
    const idA = (a.out[0] as string).split(/\s+/)[0]!;
    const idB = (b.out[0] as string).split(/\s+/)[0]!;
    const ls = await vibem(['node', 'token', 'ls']);
    expect(ls.code, ls.err.join('\n')).toBe(0);
    const text = ls.out.join('\n');
    expect(text).toContain(`${idA}  deck  created `);
    expect(text).toContain(idB);
    // Never the secret.
    expect(text).not.toContain(a.out[1] as string);
    expect((await vibem(['node', 'token', 'rm', idA])).out).toEqual([`join token ${idA} revoked`]);
    expect((await vibem(['node', 'token', 'ls'])).out.join('\n')).not.toContain(idA);
    // A revoked token cannot join.
    await expect(
      joinMaster({ master: m.url, joinToken: a.out[1] as string, name: 'x', hello: nodeHello() }),
    ).rejects.toThrow();
    // Other tokens (here the owner's own) are not removable this way.
    const tokens = await vibem(['node', 'token', 'rm', '01ARZ3NDEKTSV4RRFFQ69G5FAV']);
    expect(tokens.code).toBe(2);
    expect(tokens.err.join('\n')).toContain('is not an unused join token');
    await vibem(['node', 'token', 'rm', idB]);
  });

  it('token create, then ls/show show the joined node and its heartbeat', async () => {
    const created = await vibem(['node', 'token', 'create', '--name', 'pi', '--ttl', '600']);
    expect(created.code).toBe(0);
    const secret = created.out[1] as string;
    expect(created.out[2]).toMatch(/vibem-node join --master http:\/\/127\.0\.0\.1:\d+ --token/);
    // Without the master's internal TLS: no fingerprint; the Docker line for a remote node (task 90).
    expect(created.out[2]).not.toContain('--ca-sha256');
    expect(created.out[3]).toMatch(
      /^or with Docker from a checkout: VIBEM_MASTER_URL=http:\/\/127\.0\.0\.1:\d+ VIBEM_JOIN_TOKEN=<the token above> docker compose -p vibem-node --profile node up -d --build$/,
    );
    expect((await vibem(['node', 'token', 'create', '--ttl', '5'])).code).toBe(2);

    const joined = await joinMaster({ master: m.url, joinToken: secret, name: 'pi-5', hello: nodeHello() });
    const agent = new NodeAgent({
      master: m.url,
      token: joined.token,
      hello: () => nodeHello({ arch: 'arm64' }),
      heartbeat: () => ({
        cpu: 7,
        ram: { total_mb: 8000, free_mb: 6000 },
        temperature: 51.5,
        disk_usage: {
          measured_at: '2026-11-25T12:00:00.000Z',
          images_mb: 1000,
          caches_mb: 200,
          workspaces_mb: 34,
          total_mb: 1234,
        },
        // System facts (task VM-133).
        system: {
          collected_at: '2026-11-25T12:00:00.000Z',
          hostname: 'pi5',
          os: { name: 'Debian GNU/Linux 13 (trixie)', kernel: '6.12.47', arch: 'arm64' },
          uptime_s: 7200,
          cpu: { model: 'Cortex-A76', cores: 4 },
          swap: null,
          mounts: [{ path: '/', fs: 'ext4', total_mb: 480_000, free_mb: 300_000 }],
          docker: null,
          host: { systemd: 'systemd 257', host_runtime: 'sudo', in_container: false },
          network: { addresses: [{ iface: 'eth0', address: '10.0.1.20' }], master_url: 'http://10.0.1.5:3100' },
          vibem: { version: '0.4.0', protocol: 27, data_dir: '/var/lib/vibemachine' },
        },
      }),
    });
    agent.start();
    try {
      const end = Date.now() + 8000;
      let ls = await vibem(['node', 'ls']);
      while (!ls.out.join('\n').includes('cpu 7%') && Date.now() < end) {
        await new Promise((r) => setTimeout(r, 25));
        ls = await vibem(['node', 'ls']);
      }
      expect(ls.out[0]).toMatch(
        // The build it runs (VM-533): this node runs from sources, so no commit.
        /^pi-5 {2}ready {2}arm64 {2}\d+\.\d+\.\d+\+unknown {2}cpu 7% {2}ram 6000\/8000MB free {2}51\.5°C {2}beat \d+s ago$/,
      );
      const show = await vibem(['node', 'show', 'pi-5']);
      expect(show.out).toContain('status: ready');
      expect(show.out).toContain('ram: 6000 of 8000 MB free');
      // System facts summary (task VM-133); --json carries the full facts and no secrets.
      expect(show.out).toContain('system: pi5 · Debian GNU/Linux 13 (trixie) · kernel 6.12.47 · up 2 h');
      expect(show.out).toContain('cpu model: Cortex-A76 · 4 cores · arm64');
      expect(show.out).toContain('mounts: / ext4 293 GB/468.8 GB free');
      expect(show.out).toContain('host: systemd systemd 257 · host runtime sudo · on the host');
      expect(show.out).toContain('network: 10.0.1.20 (eth0)');
      const full = await vibem(['node', 'show', 'pi-5', '--json']);
      const parsed = JSON.parse(full.out.join('\n')) as { last_heartbeat: { system: { hostname: string } } };
      expect(parsed.last_heartbeat.system.hostname).toBe('pi5');
      expect(full.out.join('\n')).not.toMatch(/vbm_[A-Za-z0-9]|"token"/);
      // Task 132: VibeMachine disk usage (no disk totals in this heartbeat, so no budget).
      expect(show.out).toContain('vibem disk: 1234 of ? MB');
      // Task 131: resources (heartbeat has no cpus/disk here: only memory is known) and node set.
      // Adaptive reserve (task VM-130): max(768 MB, 10 % of 8000) = 800 MB, explained next to the amounts.
      expect(show.out).toContain('allocatable: memory 7200 MB, pids 8192');
      expect(show.out.find((l) => l.startsWith('reserve: '))).toMatch(
        /^reserve: cpus 0, memory 800 MB, disk 20 GB \(memory adaptive: max\(768 MB, 10% of RAM\), at most 4 GB; CPU 0/,
      );
      expect(show.out).toContain('per-run max: memory 7200 MB (runs without a set limit get it)');
      const set = await vibem([
        'node',
        'set',
        'pi-5',
        '--allocatable',
        'cpus=3,memory_mb=5120',
        '--per-run-max',
        'memory_mb=3072',
        '--label',
        'gpu=none',
      ]);
      expect(set.code, set.err.join('\n')).toBe(0);
      expect(set.out[0]).toBe(
        'pi-5: max runs 1; allocatable cpus 3, memory 5120 MB, pids 8192; per-run max cpus 3, memory 3072 MB',
      );
      const tooBig = await vibem(['node', 'set', 'pi-5', '--per-run-max', 'memory_mb=9000']);
      expect(tooBig.code).toBe(1);
      expect(tooBig.err.join('\n')).toMatch(/exceeds allocatable/);
      expect((await vibem(['node', 'set', 'pi-5', '--allocatable', 'memory_mb=default'])).out[0]).toMatch(
        /memory 7200 MB/,
      );
      expect((await vibem(['node', 'set', 'pi-5', '--allocatable', 'gpus=1'])).code).toBe(2);
      // pids is allocatable-only (task 230): a client-side usage error listing the valid keys.
      for (const opt of ['--reserve', '--per-run-max']) {
        const bad = await vibem(['node', 'set', 'pi-5', opt, 'pids=1']);
        expect(bad.code).toBe(2);
        expect(bad.err.join('\n')).toContain(`${opt}: expected key=value with keys cpus, memory_mb, disk_gb`);
        expect(bad.err.join('\n')).not.toMatch(/disk_gb, pids/);
      }
      expect((await vibem(['node', 'set', 'pi-5', '--allocatable', 'pids=4096'])).code).toBe(0);
      // Task 314: capacity.max_runs from the CLI, shown readably.
      expect((await vibem(['node', 'set', 'pi-5', '--max-runs', '2'])).out[0]).toMatch(/^pi-5: max runs 2;/);
      expect((await vibem(['node', 'show', 'pi-5'])).out).toContainEqual(
        expect.stringMatching(/^capacity: max 2 runs, min free RAM \d+ MB, max \d+ °C$/),
      );
      expect((await vibem(['node', 'set', 'pi-5', '--max-runs', '-1'])).code).toBe(2);
      expect((await vibem(['node', 'set', 'pi-5'])).code).toBe(2);
      // Task VM-134: any node setting with --set key=value; lists comma-separated; "default" resets.
      const knobs = await vibem([
        'node',
        'set',
        'pi-5',
        '--set',
        'runs.swap_mb=512',
        '--set',
        'runtime.allowed_modes=dev,test',
        '--set',
        'runtime.docker_in_run=off',
      ]);
      expect(knobs.code, knobs.err.join('\n')).toBe(0);
      expect(knobs.out.slice(1)).toEqual([
        '  runs.swap_mb = 512 MB',
        '  runtime.allowed_modes = dev, test',
        '  runtime.docker_in_run = no',
      ]);
      const settings = await vibem(['node', 'settings', 'pi-5']);
      expect(settings.out).toContain('resources:');
      expect(settings.out).toContain('  runs.swap_mb  512 MB  set  default 0 MB');
      expect(settings.out).toContain('  runs.cpu_shares  256  default 256');
      expect(settings.out).toContain('  maintenance.prune_window  by hand  default by hand');
      expect((await vibem(['node', 'set', 'pi-5', '--set', 'runs.swap_mb=default'])).out[1]).toBe(
        '  runs.swap_mb = 0 MB',
      );
      const unknown = await vibem(['node', 'set', 'pi-5', '--set', 'nope=1']);
      expect(unknown.code).toBe(2);
      expect(unknown.err.join('\n')).toContain('unknown node setting nope');
      const refused = await vibem(['node', 'set', 'pi-5', '--set', 'runs.oom_score_adj=2000']);
      expect(refused.code).toBe(1);
      expect(refused.err.join('\n')).toContain('runs.oom_score_adj must be at most 1000');
      // --help lists every knob with its default.
      const help = await vibem(['node', 'set', '--help']);
      const text = help.out.join('\n');
      for (const k of ['runtime.network_ceiling', 'max_runs_per_mode.terminal', 'maintenance.auto_update', 'status']) {
        expect(text).toContain(`    ${k}  (`);
      }
      expect(text).toContain('runtime.network_ceiling  (full|allowlist|none; default full)');
      // Task VM-135: automatic mounts and env vars.
      const added = await vibem([
        'node',
        'mount',
        'add',
        'pi-5',
        '/srv/models',
        '--target',
        '/data/models',
        '--required',
        '--modes',
        'dev,test',
      ]);
      expect(added.code, added.err.join('\n')).toBe(0);
      const mounts = await vibem(['node', 'mount', 'ls', 'pi-5']);
      expect(mounts.out).toContain('m1  /srv/models → /data/models  ro  modes dev, test  required  presence unknown');
      expect(mounts.out.some((l) => l.startsWith('(node)  /vibem/cache  rw  built in'))).toBe(true);
      const forbidden = await vibem(['node', 'mount', 'add', 'pi-5', '/home/pi/.claude', '--target', '/data/c']);
      expect(forbidden.code).toBe(1);
      expect(forbidden.err.join('\n')).toContain('hard rule 5');
      expect((await vibem(['node', 'env', 'set', 'pi-5', 'HF_HOME=/data/models'])).code).toBe(0);
      const sec = await vibem([
        'node',
        'env',
        'set',
        'pi-5',
        'HF_TOKEN',
        '--secret',
        'HUB_TOKEN',
        '--projects',
        'shop',
      ]);
      expect(sec.out).toEqual(['HF_HOME  /data/models  all', 'HF_TOKEN  secret:HUB_TOKEN  projects shop']);
      expect((await vibem(['node', 'env', 'set', 'pi-5', 'X'])).code).toBe(2);
      expect((await vibem(['node', 'env', 'set', 'pi-5', 'PATH=/x'])).code).toBe(1);
      expect((await vibem(['node', 'env', 'unset', 'pi-5', 'HF_HOME'])).out).toEqual([
        'HF_TOKEN  secret:HUB_TOKEN  projects shop',
      ]);
      expect((await vibem(['node', 'mount', 'rm', 'pi-5', '/data/models'])).out).toContain(
        'no automatic mounts (vibem node mount add <node> <host path>)',
      );
      const json = await vibem(['node', 'ls', '--json']);
      expect((JSON.parse(json.out.join('\n')) as { items: { name: string }[] }).items[0]?.name).toBe('pi-5');
      expect((await vibem(['node', 'show', 'nope'])).code).toBe(1);
      // Task 214: this agent has no account store → the node answers unsupported (409 node_unsupported, exit 1).
      const wipe = await vibem(['node', 'wipe-accounts', 'pi-5']);
      expect(wipe.code).toBe(1);
      expect(wipe.err.join('\n')).toMatch(/no account store/);
      // Task 132: no budget without disk totals → a target is needed; this agent has no disk GC.
      expect((await vibem(['node', 'gc', 'pi-5'])).err.join('\n')).toMatch(/no disk budget yet/);
      const gc = await vibem(['node', 'gc', 'pi-5', '--target-mb', '100']);
      expect(gc.code).toBe(1);
      expect(gc.err.join('\n')).toMatch(/no disk GC/);
    } finally {
      agent.stop();
    }
  });
});

describe('vibem node rm (task VM-274)', () => {
  it('explains first; refuses a connected node with active runs; removes it: token revoked, socket closed, audited', async () => {
    const tok = await vibem(['node', 'token', 'create', '--name', 'gone']);
    const joined = await joinMaster({
      master: m.url,
      joinToken: tok.out[1] as string,
      name: 'nuc-old',
      hello: nodeHello(),
    });
    const agent = new NodeAgent({
      master: m.url,
      token: joined.token,
      hello: () => nodeHello(),
      heartbeat: () => ({}),
      initialBackoffMs: 20,
    });
    agent.start();
    try {
      const until = async (ok: () => boolean) => {
        const end = Date.now() + 8000;
        while (!ok() && Date.now() < end) await new Promise((r) => setTimeout(r, 25));
        expect(ok()).toBe(true);
      };
      await until(() => agent.state === 'connected');
      const id = joined.node.id;
      // Without the name: only what would happen.
      const dry = await vibem(['node', 'rm', 'nuc-old']);
      expect(dry.code, dry.err.join('\n')).toBe(0);
      expect(dry.out.join('\n')).toContain('would remove node nuc-old');
      expect(m.db.repos.nodes.get(id)).toBeDefined();
      expect((await vibem(['node', 'rm', 'nuc-old', '--confirm-name', 'nuc'])).code).toBe(2);
      // An active run on the connected node: refused, naming it.
      const project = m.db.repos.projects.create({ slug: 'rm-node', name: 'rm node' });
      const run = m.db.repos.runs.create({
        project_id: project.id,
        mode: 'dev',
        provider: 'codex',
        model: 'm',
        effort: 'low',
        prompt: 'x',
        node_id: id,
      } as never);
      m.db.repos.runs.update(run.id, { status: 'running' } as never);
      const busy = await vibem(['node', 'rm', 'nuc-old', '--confirm-name', 'nuc-old']);
      expect(busy.code).not.toBe(0);
      expect(busy.err.join('\n')).toContain(run.id);
      m.db.repos.runs.update(run.id, { status: 'succeeded' } as never);

      const rm = await vibem(['node', 'rm', 'nuc-old', '--confirm-name', 'nuc-old']);
      expect(rm.code, rm.err.join('\n')).toBe(0);
      expect(rm.out).toEqual(['node nuc-old removed (its data stays on the machine)']);
      expect(m.db.repos.nodes.get(id)).toBeUndefined();
      expect(m.db.repos.apiTokens.list({ scope: `node:${id}` })).toEqual([]);
      // The run keeps its history without the node.
      expect(m.db.repos.runs.get(run.id)?.node_id).toBeNull();
      expect((await vibem(['node', 'ls'])).out.join('\n')).not.toContain('nuc-old');
      // The node cannot connect again with its old token.
      await until(() => agent.state !== 'connected');
      await new Promise((r) => setTimeout(r, 200));
      expect(agent.state).not.toBe('connected');
      const audit = m.db.repos.events.list({ type: 'node.removed' } as never) as unknown as {
        data: { name: string; wiped: boolean };
      }[];
      expect(audit.map((e) => e.data)).toEqual([expect.objectContaining({ name: 'nuc-old', wiped: false })]);
    } finally {
      agent.stop();
    }
  });
});

describe('vibem node show: auto-update (task VM-438)', () => {
  it('shows the channel and why there is no target (this test master runs from sources)', async () => {
    m.db.repos.nodes.create({ name: 'au-box', arch: 'arm64' });
    // follow_master is the default (VM-1593).
    expect((await vibem(['node', 'show', 'au-box'])).out.join('\n')).toContain(
      'auto-update: follow_master · the master runs without a build stamp (from sources): nothing to update to',
    );
    const set = await vibem(['node', 'set', 'au-box', '--set', 'maintenance.auto_update=latest']);
    expect(set.code, set.err.join('\n')).toBe(0);
    const show = await vibem(['node', 'show', 'au-box']);
    expect(show.out.join('\n')).toContain(
      'auto-update: latest · the master runs without a build stamp (from sources): nothing to update to',
    );
    const json = await vibem(['node', 'show', 'au-box', '--json']);
    expect(JSON.parse(json.out.join('\n')).auto_update).toMatchObject({
      channel: 'latest',
      target: null,
      update_available: false,
    });
  });
});

describe('vibem node update: image update (task VM-448)', () => {
  it('a master on a local build updates nothing (VM-1581); --step keeps the OS plan', async () => {
    m.db.repos.nodes.create({ name: 'up-box', arch: 'amd64' });
    const local = 'the master runs a local build, not a published image: update nodes with the deploy scripts';
    expect((await vibem(['node', 'show', 'up-box'])).out.join('\n')).toContain(`update: ${local}`);
    const json = await vibem(['node', 'show', 'up-box', '--json']);
    expect(JSON.parse(json.out.join('\n')).update).toMatchObject({
      available: false,
      reason: local,
      in_process: false,
      protocol_mismatch: null,
    });
    const res = await vibem(['node', 'update', 'up-box']);
    expect(res.code).not.toBe(0);
    expect(res.err.join('\n')).toContain('this master runs a local build, not a published image');
    const plan = await vibem(['node', 'update', 'up-box', '--step', 'apt=apt-get upgrade -y']);
    expect(plan.err.join('\n')).toContain('--reason and --downtime are required');
  });

  it('update-packages (VM-489): usage errors, a disconnected node is refused', async () => {
    m.db.repos.nodes.create({ name: 'pkg-box', arch: 'amd64' });
    const both = await vibem(['node', 'update-packages', 'pkg-box', '--all']);
    expect(both.code).toBe(2);
    expect(both.err.join('\n')).toContain('give a node or --all');
    expect((await vibem(['node', 'update-packages'])).code).toBe(2);
    expect((await vibem(['node', 'update-packages', 'pkg-box', '--os'])).err.join('\n')).toContain('--os needs --wait');
    const res = await vibem(['node', 'update-packages', 'pkg-box', '--tools']);
    expect(res.code).not.toBe(0);
    expect(res.err.join('\n')).toContain('the node is not connected');
  });
});

describe('vibem node rm --wipe (task VM-275)', () => {
  const until = async (ok: () => boolean) => {
    const end = Date.now() + 8000;
    while (!ok() && Date.now() < end) await new Promise((r) => setTimeout(r, 25));
    expect(ok()).toBe(true);
  };
  async function joinAgent(name: string, removeSelf?: NodeAgentOptions['removeSelf']) {
    const tok = await vibem(['node', 'token', 'create', '--name', name]);
    const joined = await joinMaster({ master: m.url, joinToken: tok.out[1] as string, name, hello: nodeHello() });
    const agent = new NodeAgent({
      master: m.url,
      token: joined.token,
      hello: () => nodeHello(),
      heartbeat: () => ({}),
      initialBackoffMs: 20,
      ...(removeSelf ? { removeSelf } : {}),
    });
    agent.start();
    await until(() => agent.state === 'connected');
    return { agent, id: joined.node.id };
  }

  it('the node answers its plan first, then the master removes it; audited wiped: true', async () => {
    const asked: { wipe: boolean }[] = [];
    const { agent, id } = await joinAgent('box-wipe', (input) => {
      asked.push(input);
      return Promise.resolve({
        container: 'vibem-node',
        volumes: ['vibem-node-data'],
        data_dir: '/var/lib/vibemachine/node',
        notes: ['Docker images stay on the machine'],
      });
    });
    try {
      const dry = await vibem(['node', 'rm', 'box-wipe', '--wipe']);
      expect(dry.out.join('\n')).toContain('with --wipe the node (when online) kills its runs');
      expect(dry.out.at(-1)).toBe('to remove it: vibem node rm box-wipe --confirm-name box-wipe --wipe');
      expect(asked).toEqual([]);
      const rm = await vibem(['node', 'rm', 'box-wipe', '--confirm-name', 'box-wipe', '--wipe']);
      expect(rm.code, rm.err.join('\n')).toBe(0);
      expect(asked).toEqual([{ wipe: true }]);
      expect(rm.out).toEqual([
        'node box-wipe removed; the machine wipes /var/lib/vibemachine/node and container vibem-node',
        '  note: Docker images stay on the machine',
      ]);
      expect(m.db.repos.nodes.get(id)).toBeUndefined();
      const audit = m.db.repos.events.list({ type: 'node.removed' } as never) as unknown as {
        data: Record<string, unknown>;
      }[];
      expect(audit.map((e) => e.data).find((d) => d.name === 'box-wipe')).toMatchObject({
        wiped: true,
        container: 'vibem-node',
        volumes: ['vibem-node-data'],
      });
    } finally {
      agent.stop();
    }
  });

  it('a node that cannot wipe itself and an offline node are removed keeping their data, with a note', async () => {
    const { agent } = await joinAgent('box-plain');
    try {
      const rm = await vibem(['node', 'rm', 'box-plain', '--confirm-name', 'box-plain', '--wipe', '--json']);
      expect(rm.code, rm.err.join('\n')).toBe(0);
      expect(JSON.parse(rm.out.join('\n'))).toMatchObject({
        removed: true,
        wiped: false,
        notes: ['box-plain cannot wipe itself (this node cannot remove itself): its data stays on the machine'],
      });
    } finally {
      agent.stop();
    }
    m.db.repos.nodes.create({ name: 'box-off', arch: 'arm64' } as never);
    const off = await vibem(['node', 'rm', 'box-off', '--confirm-name', 'box-off', '--wipe']);
    expect(off.code, off.err.join('\n')).toBe(0);
    expect(off.out).toEqual([
      'node box-off removed (its data stays on the machine)',
      '  note: box-off is offline: its data stays on the machine (remove it there)',
    ]);
  });
});

describe('vibem device set --projects (task VM-39)', () => {
  it('sends the project choice: a list, all, none; usage errors for mixed values', async () => {
    const alpha = m.db.repos.projects.create({ slug: 'alpha', name: 'Alpha' });
    const beta = m.db.repos.projects.create({ slug: 'beta', name: 'Beta' });
    const node = m.db.repos.nodes.create({ name: 'devbox', arch: 'arm64' } as never);
    const dev = m.db.repos.devices.create({
      node_id: node.id,
      kind: 'serial',
      match: { vendor: '0403', product: '6001', serial: 'A1' } as never,
      label: 'ftdi',
    });
    const get = () => m.db.repos.devices.get(dev.id)!;

    const one = await vibem(['device', 'set', 'devbox', dev.id, '--projects', 'alpha']);
    expect(one.code, one.err.join('\n')).toBe(0);
    expect(get()).toMatchObject({ allowed_projects: [alpha.id], all_projects: false });

    // With other flags the list is not dropped; comma lists and repeats work.
    expect((await vibem(['device', 'set', 'devbox', dev.id, '--expose', '--projects', 'alpha,beta'])).code).toBe(0);
    expect(get()).toMatchObject({ expose: true, allowed_projects: [alpha.id, beta.id] });

    expect((await vibem(['device', 'set', 'devbox', dev.id, '--projects', 'all'])).code).toBe(0);
    expect(get().all_projects).toBe(true);
    expect((await vibem(['device', 'set', 'devbox', dev.id, '--projects', 'none'])).code).toBe(0);
    expect(get()).toMatchObject({ all_projects: false, allowed_projects: [] });

    expect((await vibem(['device', 'set', 'devbox', dev.id, '--projects', 'all,alpha'])).code).toBe(2);
    expect((await vibem(['device', 'set', 'devbox', dev.id])).code).toBe(2);
  });

  it('cordon and uncordon (task VM-450): show says why it is cordoned', async () => {
    m.db.repos.nodes.create({ name: 'cordon-me', arch: 'arm64' });
    expect((await vibem(['node', 'cordon', 'cordon-me'])).out).toEqual(['cordon-me: cordoned (owner)']);
    const show = await vibem(['node', 'show', 'cordon-me']);
    expect(show.out).toContain('status: cordoned (owner)');
    // Problems (task VM-469): every one in show, the main one in ls.
    expect(show.out).toContain('problems:');
    expect(show.out.join('\n')).toMatch(
      / {2}WARNING Cordoned by the owner \(since .+\): .* → vibem node uncordon cordon-me/,
    );
    const ls = await vibem(['node', 'ls']);
    expect(ls.out.find((l) => l.startsWith('cordon-me'))).toMatch(/! Never connected \(\+1\)$/);
    // It never connected: uncordoned, it is offline, not ready (VM-557).
    expect((await vibem(['node', 'uncordon', 'cordon-me'])).out).toEqual(['cordon-me: unreachable']);
    expect((await vibem(['node', 'uncordon'])).code).toBe(2);
  });

  it('drain (task VM-5): draining while runs are active, --wait until drained; uncordon ends it', async () => {
    const node = m.db.repos.nodes.create({ name: 'drain-me', arch: 'arm64' });
    const project = m.db.repos.projects.create({ slug: 'drain-p', name: 'Drain' });
    const run = m.db.repos.runs.create({
      project_id: project.id,
      mode: 'dev',
      provider: 'claude',
      model: 'haiku',
      effort: 'low',
      status: 'running',
      node_id: node.id,
    });
    expect((await vibem(['node', 'drain', 'drain-me'])).out).toEqual(['drain-me: draining — 1 active run(s) left']);
    // Still busy after the wait: exit 1.
    const busy = await vibem(['node', 'drain', 'drain-me', '--wait', '6']);
    expect(busy.code).toBe(1);
    expect(busy.out).toEqual(['drain-me: draining — 1 active run(s) left']);
    m.db.repos.runs.update(run.id, { status: 'succeeded' });
    const done = await vibem(['node', 'drain', 'drain-me', '--wait', '60']);
    expect(done.code).toBe(0);
    expect(done.out).toEqual(['drain-me: cordoned (drain)']);
    expect((await vibem(['node', 'show', 'drain-me'])).out).toContain('status: cordoned (drain)');
    expect((await vibem(['node', 'uncordon', 'drain-me'])).out).toEqual(['drain-me: unreachable']);
    expect((await vibem(['node', 'drain'])).code).toBe(2);
  });

  it('exec streams a command on a node: stdout to stdout, stderr to stderr, its exit code (task VM-347)', async () => {
    const created = await vibem(['node', 'token', 'create', '--name', 'exec-pi']);
    const joined = await joinMaster({
      master: m.url,
      joinToken: created.out[1] as string,
      name: 'exec-pi',
      hello: nodeHello(),
    });
    const asked: { command: string; as: string; timeout_s: number; memory_mb: number; cwd?: string | undefined }[] = [];
    const agent = new NodeAgent({
      master: m.url,
      token: joined.token,
      hello: () => nodeHello(),
      heartbeat: () => ({}),
      initialBackoffMs: 20,
      exec: (input, out) => {
        asked.push(input);
        out('stdout', ['/dev/root  29G']);
        out('stderr', ['df: /proc: permission denied']);
        return Promise.resolve({
          exit_code: 2,
          signal: null,
          timed_out: false,
          cancelled: false,
          duration_ms: 5,
          stdout_bytes: 15,
          stderr_bytes: 29,
          truncated: false,
          user: 'node (uid 1000)',
          error: null,
        });
      },
    } satisfies NodeAgentOptions);
    agent.start();
    try {
      for (let i = 0; i < 250 && agent.state !== 'connected'; i++) await new Promise((r) => setTimeout(r, 20));
      const r = await vibem(['node', 'exec', 'exec-pi', '--timeout', '30', '--memory', '64', '--', 'df', '-h', "it's"]);
      expect(r.code, r.err.join('\n')).toBe(2);
      expect(r.out).toEqual(['/dev/root  29G']);
      expect(r.err).toContain('df: /proc: permission denied');
      expect(r.err).toContain("vibem: $ df -h 'it'\\''s'");
      expect(r.err.at(-1)).toMatch(/^vibem: failed: exit 2/);
      expect(asked).toEqual([{ command: "df -h 'it'\\''s'", as: 'node', timeout_s: 30, memory_mb: 64 }]);
      // Root needs the owner's switch on the node.
      const root = await vibem(['node', 'exec', 'exec-pi', '--as', 'host', '--', 'id']);
      expect(root.code).not.toBe(0);
      expect(root.err.join('\n')).toMatch(/runtime\.allow_host_exec/);
      expect((await vibem(['node', 'exec', 'exec-pi', '--as', 'root', '--', 'id'])).code).toBe(2);
      const detached = await vibem(['node', 'exec', 'exec-pi', '--detach', '--', 'uptime']);
      expect(detached.out[0]).toMatch(/^[0-9A-Z]{26} {2}started \(vibem job logs /);

      // A controller's root command (task VM-1035): --wait blocks until the owner approves; the master runs it, the
      // CLI streams its output and exits with its code — the controller never repeats the call.
      await m.app.inject({
        method: 'PATCH',
        url: '/api/v1/nodes/exec-pi',
        headers: { authorization: `Bearer ${m.owner}` },
        payload: { settings: { 'runtime.allow_host_exec': true } },
      });
      const ctl = m.tokens.create({ scope: 'controller:global' }).secret;
      const asController = async (argv: string[]) => {
        const io = fakeIO({ env: { VIBEM_API: m.url, VIBEM_TOKEN: ctl } });
        const code = await main(argv, io);
        return { code, out: io.stdout, err: io.stderr };
      };
      const before = asked.length;
      const openItem = () =>
        m.db.repos.inbox
          .list({ status: 'open' })
          .find((i) => i.gate === 'confirm' && i.created_by === 'controller:global');
      const blocked = asController(['node', 'exec', 'exec-pi', '--as', 'host', '--wait', '20', '--', 'id']);
      for (let i = 0; i < 250 && !openItem(); i++) await new Promise((r) => setTimeout(r, 20));
      const item = openItem()!;
      expect(item.context).toContain('- Command: `id`');
      expect(asked).toHaveLength(before);
      const answered = await m.app.inject({
        method: 'POST',
        url: `/api/v1/inbox/${item.id}/answer`,
        headers: { authorization: `Bearer ${m.owner}` },
        payload: { option: 'approve' },
      });
      expect(answered.statusCode).toBe(200);
      const approved = await blocked;
      expect(approved.code, approved.err.join('\n')).toBe(2);
      expect(approved.out).toEqual(['/dev/root  29G']);
      expect(approved.err.join('\n')).toContain(`waiting up to 20s for the owner's approval of inbox item ${item.id}`);
      expect(asked.slice(before)).toMatchObject([{ command: 'id', as: 'host' }]);

      // Nobody answers: after the wait it says the approval is pending and that the master runs it later.
      const timedOut = await asController(['node', 'exec', 'exec-pi', '--as', 'host', '--wait', '1', '--', 'uptime']);
      expect(timedOut.code).not.toBe(0);
      expect(timedOut.err.join('\n')).toMatch(/confirmation_pending: pending approval [0-9A-Z]{26}/);
      expect(asked).toHaveLength(before + 1);
    } finally {
      agent.stop();
    }
  });
});
