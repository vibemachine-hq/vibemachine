// CLI node commands (task 30): join token, a node that joins and heartbeats, visible in `vibem node ls|show`.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { NodeAgent, joinMaster, nodeHello } from '../../node/src/index.js';
import { main } from '../src/index.js';
import { fakeIO } from './io.js';
import { startTestMaster, type TestMaster } from './master.js';

let m: TestMaster;
beforeAll(async () => {
  m = await startTestMaster();
});
afterAll(async () => {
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
      /^or with Docker: VIBEM_MASTER_URL=http:\/\/127\.0\.0\.1:\d+ VIBEM_JOIN_TOKEN=<the token above> docker compose -p vibem-node --profile node up -d --build$/,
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
        /^pi-5 {2}ready {2}arm64 {2}cpu 7% {2}ram 6000\/8000MB free {2}51\.5°C {2}beat \d+s ago$/,
      );
      const show = await vibem(['node', 'show', 'pi-5']);
      expect(show.out).toContain('status: ready');
      expect(show.out).toContain('ram: 6000 of 8000 MB free');
      // Task 132: VibeMachine disk usage (no disk totals in this heartbeat, so no budget).
      expect(show.out).toContain('vibem disk: 1234 of ? MB');
      // Task 131: resources (heartbeat has no cpus/disk here: only memory is known) and node set.
      expect(show.out).toContain('allocatable: memory 5952 MB, pids 8192');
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
        /memory 5952 MB/,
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
});
