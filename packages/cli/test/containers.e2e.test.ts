// CLI inventory commands (task 180): `vibem container|image|volume ls` over the nodes' inventory reports.
import { request } from 'node:http';
import { PassThrough } from 'node:stream';
import { managedLabels, type LogsOpenMessage, type NodeInventory } from '@vibem/shared';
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

async function vibem(argv: string[], env: Record<string, string> = {}) {
  const io = fakeIO({ env: { VIBEM_API: m.url, VIBEM_TOKEN: m.owner, ...env } });
  const code = await main(argv, io);
  return { code, out: io.stdout, err: io.stderr, bytes: Buffer.concat(io.stdoutBytes).toString('utf8') };
}

/** Followed logs the fake node serves (task 258): every `logs.open` and its stream. */
const follows: { msg: LogsOpenMessage; log: PassThrough }[] = [];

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

// One flow on purpose (VM-1528): the first test joins the node and starts its agent, the later ones act on that
// node's inventory, so the order stays fixed under --sequence.shuffle.
describe('vibem container|image|volume ls (task 180)', { shuffle: false }, () => {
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
      containerLogs: (msg) => {
        if (!['c1', 'c2'].includes(msg.container)) {
          return Promise.reject(
            Object.assign(new Error(`container ${msg.container} not found`), { code: 'not_found' }),
          );
        }
        const log = new PassThrough();
        follows.push({ msg, log });
        log.write(`${msg.container} line 1\n`);
        return Promise.resolve(log);
      },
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

    // A project controller may not read node inventories: its own project's managed objects instead (VM-815).
    const ctl = { VIBEM_TOKEN: m.tokens.create({ scope: `controller:${projectId}` }).secret, VIBEM_PROJECT: 'demo' };
    const ctlImages = await vibem(['image', 'ls'], ctl);
    expect(ctlImages.code, ctlImages.err.join('\n')).toBe(0);
    expect(ctlImages.err).toEqual([
      'node inventories are not readable with this token: managed images of project demo only',
    ]);
    expect(ctlImages.out).toEqual([
      expect.stringMatching(/^pi-5 {2}vibem-project-demo:abc {2}600 MB {2}1 container {2}image_build project demo$/),
    ]);
    expect((await vibem(['container', 'ls', '--node', 'pi-5'], ctl)).out).toHaveLength(1);
    expect((await vibem(['volume', 'ls', '--node', 'other'], ctl)).out).toEqual([]);
    // Without a project of its own the refusal stands.
    expect((await vibem(['image', 'ls'], { VIBEM_TOKEN: ctl.VIBEM_TOKEN })).code).toBe(1);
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

  it('container prune --older-than and --only send the VM-1019 options (VM-1179)', async () => {
    const labels = managedLabels({ kind: 'test_stack', createdBy: 'system', project: projectId });
    const owned = { labels, managed: true, project_id: projectId, kind: 'test_stack' };
    const stopped = (id: string, name: string, days: number) => ({
      id,
      name,
      image: 'postgres:16',
      state: 'exited',
      status: 'Exited (0)',
      created_at: new Date(Date.now() - days * 86_400_000).toISOString(),
      ports: [],
      ...owned,
      run_id: null,
    });
    later.containers.push(
      stopped('a'.repeat(64), 'vibem-test-old-db', 10),
      stopped('b'.repeat(64), 'vibem-test-new-db', 1),
    );
    later.volumes.push({ name: 'vibem-test-old-data', driver: 'local', created_at: null, ...owned });

    // Age: a volume without a creation time stays.
    const aged = await vibem(['container', 'prune', '--node', 'pi-5', '--volumes', '--older-than', '7']);
    expect(aged.code, aged.err.join('\n')).toBe(0);
    expect(aged.out).toEqual([
      'would remove  container  vibem-test-old-db  test_stack exited',
      'dry run: repeat with --apply to remove',
    ]);
    expect((await vibem(['container', 'prune', '--node', 'pi-5', '--older-than', '0'])).code).toBe(2);

    // Selection by a name and an id prefix (comma list and a repeated option); the request carries full targets.
    const picked = await vibem([
      'container',
      'prune',
      '--node',
      'pi-5',
      '--volumes',
      '--only',
      'bbbbbbbbbbbb,vibem-test-old-data',
      '--json',
    ]);
    expect(picked.code, picked.err.join('\n')).toBe(0);
    const job = JSON.parse(picked.out.join('\n')) as {
      params: Record<string, unknown>;
      result: { would_remove: { name: string }[] };
    };
    expect(job.params).toMatchObject({ only: ['b'.repeat(64), 'vibem-test-old-data'], dry_run: true });
    expect(job.result.would_remove.map((i) => i.name)).toEqual(['vibem-test-new-db', 'vibem-test-old-data']);

    // An unknown value (or one the age filter dropped) fails before anything is removed.
    const before = actions.length;
    const unknown = await vibem([
      'container',
      'prune',
      '--node',
      'pi-5',
      '--older-than',
      '7',
      '--only',
      'vibem-test-new-db',
      '--apply',
    ]);
    expect(unknown.code).toBe(1);
    expect(unknown.err[0]).toBe('vibem: not in the prune preview: vibem-test-new-db');
    expect(actions.length).toBe(before);

    const applied = await vibem([
      'container',
      'prune',
      '--node',
      'pi-5',
      '--volumes',
      '--only',
      'vibem-test-old-db',
      '--only',
      'vibem-test-old-data',
      '--apply',
    ]);
    expect(applied.code, [...applied.out, ...applied.err].join('\n')).toBe(0);
    expect(applied.out).toEqual([
      'removed  container  vibem-test-old-db  test_stack exited',
      'removed  volume  vibem-test-old-data  test_stack volume',
    ]);
    expect(later.containers.map((c) => c.name)).toContain('vibem-test-new-db');
    later.containers = later.containers.filter((c) => c.name !== 'vibem-test-new-db');
  });

  it('container logs -f streams over the node channel until the container stops (task 258)', async () => {
    const running = vibem(['container', 'logs', 'vibem-run-01jrun', '-f', '--tail', '5']);
    const end = Date.now() + 5000;
    while (follows.length === 0 && Date.now() < end) await new Promise((r) => setTimeout(r, 20));
    const f = follows.at(-1)!;
    // Logs are read-only: the owner may read unmanaged containers too (as with the one-shot logs).
    expect(f.msg).toMatchObject({ container: 'c1', tail: 5, allow_unmanaged: true });
    f.log.write('new output\n');
    f.log.end('stopped\n');
    const res = await running;
    expect(res.code, res.err.join('\n')).toBe(0);
    expect(res.bytes).toBe('c1 line 1\nnew output\nstopped\n');

    // An unmanaged container by name; --json does not stream.
    const pg = vibem(['container', 'logs', 'someones-postgres', '--follow', '--node', 'pi-5']);
    while (follows.length < 2 && Date.now() < end) await new Promise((r) => setTimeout(r, 20));
    expect(follows[1]!.msg).toMatchObject({ container: 'c2', tail: 200, allow_unmanaged: true });
    follows[1]!.log.end();
    expect((await pg).bytes).toBe('c2 line 1\n');
    expect((await vibem(['container', 'logs', 'c1', '-f', '--json'])).code).toBe(2);
    const missing = await vibem(['container', 'logs', 'nope', '-f', '--node', 'pi-5']);
    expect(missing.code).toBe(1);
    expect(missing.err).toEqual(['error: not_found: container not found on node pi-5']);

    // A client that goes away (Ctrl-C) stops the node's Docker stream.
    const req = request(`${m.url}/api/v1/nodes/pi-5/containers/c1/logs?follow=true`, {
      headers: { authorization: `Bearer ${m.owner}` },
    });
    const first = await new Promise<{ type: string; chunk: string }>((resolve, reject) => {
      req.on('response', (res) => {
        res.once('data', (c: Buffer) => resolve({ type: String(res.headers['content-type']), chunk: c.toString() }));
      });
      req.on('error', reject);
      req.end();
    });
    expect(first).toEqual({ type: expect.stringMatching(/^text\/plain/) as string, chunk: 'c1 line 1\n' });
    const last = follows.at(-1)!;
    req.destroy();
    const until = Date.now() + 5000;
    while (!last.log.destroyed && Date.now() < until) await new Promise((r) => setTimeout(r, 20));
    expect(last.log.destroyed).toBe(true);
  }, 15000);
});
