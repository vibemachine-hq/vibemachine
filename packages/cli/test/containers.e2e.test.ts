// CLI inventory commands (task 180): `vibem container|image|volume ls` over the nodes' inventory reports.
import { managedLabels, type NodeInventory } from '@vibem/shared';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { NodeAgent, joinMaster, nodeHello } from '../../node/src/index.js';
import { main } from '../src/index.js';
import { fakeIO } from './io.js';
import { startTestMaster, type TestMaster } from './master.js';

let m: TestMaster;
let agent: NodeAgent | undefined;
const actions: string[] = [];
let projectId = '';
/** Objects created on the node after the agent's first report (task 262). */
const later: { containers: NodeInventory['containers']; volumes: NodeInventory['volumes'] } = {
  containers: [],
  volumes: [],
};
beforeAll(async () => {
  m = await startTestMaster();
  projectId = m.db.repos.projects.create({ slug: 'demo', name: 'Demo' }).id;
});
afterAll(async () => {
  agent?.stop();
  await m.close();
});

async function vibem(argv: string[]) {
  const io = fakeIO({ env: { VIBEM_API: m.url, VIBEM_TOKEN: m.owner } });
  const code = await main(argv, io);
  return { code, out: io.stdout, err: io.stderr };
}

function inventory(): NodeInventory {
  const own = (kind: 'run' | 'image_build') =>
    managedLabels({ kind, createdBy: 'system', project: projectId, run: kind === 'run' ? '01JRUN' : undefined });
  const ownership = (l: Record<string, string>) => ({
    labels: l,
    managed: l['vibem.managed'] === 'true',
    project_id: l['vibem.project'] ?? null,
    kind: l['vibem.kind'] ?? null,
  });
  return {
    collected_at: new Date().toISOString(),
    containers: [
      {
        id: 'c1',
        name: 'vibem-run-01jrun',
        image: 'vibem-project-demo:abc',
        state: 'running',
        status: 'Up 2 minutes',
        created_at: '2026-11-25T10:00:00.000Z',
        ports: [{ private: 3000, public: 3105, ip: '127.0.0.1', type: 'tcp' }],
        ...ownership(own('run')),
        run_id: '01JRUN',
      },
      {
        id: 'c2',
        name: 'someones-postgres',
        image: 'postgres:16',
        state: 'exited',
        status: 'Exited (0) 1 hour ago',
        created_at: '2026-11-25T09:00:00.000Z',
        ports: [],
        ...ownership({}),
        run_id: null,
      },
      ...later.containers,
    ],
    images: [
      {
        id: 'sha256:1',
        tags: ['vibem-project-demo:abc'],
        size_bytes: 600 * 1024 * 1024,
        created_at: '2026-11-25T10:00:00.000Z',
        containers: 1,
        ...ownership(own('image_build')),
      },
      {
        id: 'sha256:2',
        tags: ['postgres:16'],
        size_bytes: 400 * 1024 * 1024,
        created_at: '2026-11-20T10:00:00.000Z',
        containers: 1,
        ...ownership({}),
      },
    ],
    volumes: [
      {
        name: 'vibem-cache-demo',
        driver: 'local',
        created_at: null,
        ...ownership({ 'vibem.managed': 'true', 'vibem.project': projectId }),
      },
      ...later.volumes,
    ],
    networks: [],
    truncated: false,
    error: null,
  };
}

describe('vibem container|image|volume ls (task 180)', () => {
  it('lists managed objects per node, unmanaged with --unmanaged, a project across nodes with --project', async () => {
    // A node without a report yet is noted on stderr.
    const none = await vibem(['node', 'token', 'create', '--name', 'x']);
    const secret = none.out.join('\n').match(/vbm_\S+/)![0];
    const joined = await joinMaster({ master: m.url, joinToken: secret, name: 'pi-5', hello: nodeHello() });
    let ls = await vibem(['container', 'ls']);
    expect(ls.code).toBe(0);
    // Once for all silent nodes, nothing on stdout (task 245).
    expect(ls.err).toEqual(['no inventory report yet: pi-5']);
    expect(ls.out).toEqual([]);
    expect((await vibem(['container', 'ls', '--node', 'pi-5'])).err).toEqual(['node pi-5: no inventory report yet']);

    agent = new NodeAgent({
      master: m.url,
      token: joined.token,
      hello: () => nodeHello(),
      heartbeat: () => ({ cpu: 1 }),
      inventory: () => Promise.resolve(inventory()),
      dockerActions: async (msg) => {
        actions.push(`${msg.action} ${msg.target}${msg.force ? ' force' : ''}`);
        if (msg.action === 'container.logs') return { ok: true, result: { logs: 'first\nsecond\n' } };
        if (msg.action === 'container.inspect') return { ok: true, result: { inspect: { Id: msg.target } } };
        if (msg.action === 'container.rm' && !msg.force && msg.target === 'c1') {
          // What the node sends for Docker's 409 (engine request line already stripped; task 250).
          const m = `cannot remove container "${msg.target}": container is running: stop the container before removing or force remove`;
          return { ok: false, error: { code: 'conflict', message: m } };
        }
        if (msg.action === 'container.rm') later.containers = later.containers.filter((c) => c.id !== msg.target);
        if (msg.action === 'volume.rm') later.volumes = later.volumes.filter((v) => v.name !== msg.target);
        return { ok: true, result: {} };
      },
    });
    agent.start();
    const end = Date.now() + 8000;
    ls = await vibem(['container', 'ls']);
    while (ls.out.length === 0 && Date.now() < end) {
      await new Promise((r) => setTimeout(r, 50));
      ls = await vibem(['container', 'ls']);
    }
    expect(ls.out).toHaveLength(1);
    expect(ls.out[0]).toMatch(
      /^pi-5 {2}vibem-run-01jrun {2}running {2}vibem-project-demo:abc {2}run project demo {2}run 01JRUN {2}3105->3000\/tcp/,
    );

    const all = await vibem(['container', 'ls', '--unmanaged', '--node', 'pi-5']);
    expect(all.out).toHaveLength(2);
    expect(all.out[1]).toContain('someones-postgres  exited  postgres:16  unmanaged');

    const images = await vibem(['image', 'ls']);
    expect(images.out).toEqual([
      expect.stringMatching(/^pi-5 {2}vibem-project-demo:abc {2}600 MB {2}1 container {2}image_build project demo$/),
    ]);
    expect((await vibem(['image', 'ls', '--unmanaged'])).out).toHaveLength(2);
    expect((await vibem(['volume', 'ls'])).out).toEqual([
      expect.stringMatching(/^pi-5 {2}vibem-cache-demo {2}local {2}managed project demo$/),
    ]);

    const proj = await vibem(['container', 'ls', '--project', 'demo', '--json']);
    const rows = JSON.parse(proj.out.join('\n')) as { name: string; node_name: string }[];
    expect(rows.map((r) => [r.name, r.node_name])).toEqual([['vibem-run-01jrun', 'pi-5']]);
    expect((await vibem(['volume', 'ls', '--project', 'demo'])).out).toHaveLength(1);
    expect((await vibem(['container', 'ls', '--project', 'nope'])).code).toBe(1);
    expect((await vibem(['container', 'ls', '--node', 'nope'])).code).toBe(1);
  });

  it('container logs|inspect|stop|restart|rm, image rm, volume rm find the node from the inventory (task 233)', async () => {
    // Runs after the ls test, which started the agent with the inventory.
    const logs = await vibem(['container', 'logs', 'vibem-run-01jrun', '--tail', '2']);
    expect(logs.code).toBe(0);
    expect(logs.out).toEqual(['first\nsecond']);
    expect(JSON.parse((await vibem(['container', 'inspect', 'c1'])).out.join('\n'))).toEqual({ Id: 'c1' });
    // The name, never the resolved id (task 250).
    expect((await vibem(['container', 'stop', 'vibem-run-01jrun'])).out).toEqual(['pi-5  stop  vibem-run-01jrun  ok']);
    expect((await vibem(['container', 'restart', 'c1', '--node', 'pi-5'])).out).toEqual([
      'pi-5  restart  vibem-run-01jrun  ok',
    ]);
    const running = await vibem(['container', 'rm', 'c1']);
    expect(running.code).toBe(1);
    expect(running.err[0]).toBe('error: conflict: container vibem-run-01jrun is running (use --force)');
    expect((await vibem(['container', 'rm', 'c1', '--force'])).code).toBe(0);
    expect((await vibem(['image', 'rm', 'vibem-project-demo:abc'])).out).toEqual([
      'pi-5  rm  vibem-project-demo:abc  ok',
    ]);
    expect((await vibem(['volume', 'rm', 'vibem-cache-demo'])).code).toBe(0);
    expect(actions).toEqual([
      'container.logs c1',
      'container.inspect c1',
      'container.stop c1',
      'container.restart c1',
      'container.rm c1',
      'container.rm c1 force',
      'image.rm sha256:1',
      'volume.rm vibem-cache-demo',
    ]);
    // Unmanaged: read-only for the owner; not in any inventory → usage error naming --node.
    const refused = await vibem(['container', 'stop', 'someones-postgres']);
    expect(refused.code).toBe(1);
    expect(refused.err.join('\n')).toMatch(/not managed by VibeMachine/);
    const missing = await vibem(['container', 'stop', 'nope']);
    expect(missing.code).toBe(2);
    expect(missing.err.join('\n')).toMatch(/pass --node/);
  });

  it('container prune previews through a job (task 247)', async () => {
    // Nothing in this inventory is prunable: the run container runs, its image is the newest of the project.
    const node = await vibem(['container', 'prune', '--node', 'pi-5', '--volumes']);
    expect(node.code, node.err.join('\n')).toBe(0);
    // The result only, no job progress lines (task 262).
    expect(node.out).toEqual(['nothing to remove']);
    const project = await vibem(['container', 'prune', '--project', 'demo']);
    expect(project.code, project.err.join('\n')).toBe(0);
    expect(project.out.at(-1)).toBe('nothing to remove');
    expect((await vibem(['container', 'prune'])).code).toBe(2);
  });

  it('container prune plans from a fresh inventory; activity names containers (task 262)', async () => {
    // Created right after the last report: the periodic report (60 s) has not seen them yet.
    const labels = managedLabels({ kind: 'test_stack', createdBy: 'system', project: projectId });
    const owned = { labels, managed: true, project_id: projectId, kind: 'test_stack' };
    later.containers.push({
      id: 'f'.repeat(64),
      name: 'vibem-test-stack-db',
      image: 'postgres:16',
      state: 'exited',
      status: 'Exited (0) 1 second ago',
      created_at: new Date().toISOString(),
      ports: [],
      ...owned,
      run_id: null,
    });
    later.volumes.push({ name: 'vibem-test-stack-data', driver: 'local', created_at: null, ...owned });
    const preview = await vibem(['container', 'prune', '--node', 'pi-5', '--volumes']);
    expect(preview.code, preview.err.join('\n')).toBe(0);
    expect(preview.out).toEqual([
      'would remove  container  vibem-test-stack-db  test_stack exited',
      'would remove  volume  vibem-test-stack-data  test_stack volume',
      'dry run: repeat with --apply to remove',
    ]);
    const applied = await vibem(['container', 'prune', '--node', 'pi-5', '--volumes', '--apply']);
    expect(applied.code, [...applied.out, ...applied.err].join('\n')).toBe(0);
    expect(applied.out).toEqual([
      'removed  container  vibem-test-stack-db  test_stack exited',
      'removed  volume  vibem-test-stack-data  test_stack volume',
    ]);
    const activity = (await vibem(['activity', '--limit', '20'])).out.join('\n');
    expect(activity).toContain('container rm vibem-test-stack-db on pi-5');
    expect(activity).not.toMatch(/[0-9a-f]{64}/);
  });
});
