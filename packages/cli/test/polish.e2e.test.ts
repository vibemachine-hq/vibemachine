// CLI polish from testing session 24 (task 303): run mode when never tested, empty container/image listings,
// `run start -p`, slugs and keys in `inbox show`, effective prompts in `prompt ls`, rollback to a non-semver version.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { NodeAgent, joinMaster, nodeHello } from '../../node/src/index.js';
import { main } from '../src/index.js';
import { fakeIO } from './io.js';
import { startTestMaster, type TestMaster } from './master.js';

let m: TestMaster;
let agent: NodeAgent;
const rollbacks: [string, string | undefined][] = [];
const collectedAt = new Date(Date.now() - 41_000).toISOString();

beforeAll(async () => {
  m = await startTestMaster();
  m.db.repos.projects.create({ slug: 'shop', name: 'Shop' });
  const join = m.app.nodes!.createJoinToken({ name: 'pi' });
  const joined = await joinMaster({ master: m.url, joinToken: join.secret, name: 'pi', hello: nodeHello() });
  agent = new NodeAgent({
    master: m.url,
    token: joined.token,
    hello: () => nodeHello({ arch: 'arm64' }),
    heartbeat: () => ({ cpu: 1, ram: { total_mb: 8000, free_mb: 6000 } }),
    inventory: async () => ({
      collected_at: collectedAt,
      containers: [
        {
          id: 'c1',
          name: 'postgres',
          image: 'postgres:16',
          state: 'running',
          status: 'Up 3 hours',
          created_at: collectedAt,
          ports: [],
          labels: {},
          managed: false,
          project_id: null,
          kind: null,
          run_id: null,
        },
      ],
      images: [],
      volumes: [],
      networks: [],
      truncated: false,
      error: null,
    }),
    tools: {
      list: async () => [],
      update: async () => ({}),
      rollback: async (name, version) => {
        rollbacks.push([name, version]);
        return { name, previous: '1.0.0', current: version ?? '0.9.0', action: 'switched', smoke: null, removed: [] };
      },
    },
  });
  agent.start();
  const end = Date.now() + 8000;
  while (agent.state !== 'connected' && Date.now() < end) await new Promise((r) => setTimeout(r, 20));
  // The first inventory report arrives right after the welcome.
  while (!m.app.nodes!.list()[0] || Date.now() < end) {
    const inv = await fetch(`${m.url}/api/v1/nodes/pi/inventory`, { headers: { authorization: `Bearer ${m.owner}` } });
    if (((await inv.json()) as { inventory: unknown }).inventory) break;
    await new Promise((r) => setTimeout(r, 20));
  }
});
afterAll(async () => {
  agent.stop();
  await m.close();
});

async function vibem(argv: string[], env: Record<string, string> = {}) {
  const io = fakeIO({ env: { VIBEM_API: m.url, VIBEM_TOKEN: m.owner, ...env } });
  const code = await main(argv, io);
  return { code, out: io.stdout, err: io.stderr };
}

describe('CLI polish (task 303)', () => {
  it('run mode says when a project was never tested', async () => {
    const project = m.db.repos.projects.create({ slug: 'never', name: 'Never' });
    const run = m.db.repos.runs.create({
      project_id: project.id,
      mode: 'dev',
      provider: 'claude',
      model: 'm',
      effort: 'low',
    } as never);
    m.db.repos.runs.update(run.id, {
      started_at: '2026-11-26T02:27:10.807Z',
      ended_at: '2026-11-26T03:01:00.000Z',
      status: 'succeeded',
    } as never);
    const res = await vibem(['run', 'mode', '-p', 'never']);
    expect(res.code).toBe(0);
    expect(res.out[1]).toContain('last test: never  oldest untested: 2026-11-26T03:01:00.000Z (max 4 h)');
  });

  it('empty listings say so, with the unmanaged count and the inventory age', async () => {
    const containers = await vibem(['container', 'ls']);
    expect(containers.out).toEqual([
      expect.stringMatching(
        /^no managed containers \(1 unmanaged: --unmanaged\); inventory from \d+ s ago \(nodes report every 60 s\)$/,
      ),
    ]);
    expect((await vibem(['image', 'ls'])).out[0]).toMatch(/^no managed images; inventory from \d+ s ago/);
    expect((await vibem(['container', 'ls', '--unmanaged'])).out[0]).toMatch(/postgres/);
  });

  it('run start accepts -p', async () => {
    const res = await vibem(['run', 'start', '-p', 'never', '--mode', 'dev']);
    expect(res.err.join('\n')).not.toMatch(/Unknown option/);
  });

  it('inbox show names the project slug and task keys', async () => {
    const project = m.db.repos.projects.resolve('shop')!;
    const task = m.db.repos.tasks.create({ project_id: project.id, title: 'Cart' } as never);
    const item = m.db.repos.inbox.create({
      project_id: project.id,
      type: 'question',
      title: 'Which currency?',
      task_ids: [task.id],
    });
    const res = await vibem(['inbox', 'show', item.id]);
    expect(res.out).toContainEqual(expect.stringMatching(/^project: +shop$/));
    expect(res.out, res.out.join('\n')).toContainEqual(expect.stringMatching(new RegExp(`^tasks: +${task.key}$`)));
  });

  it('inbox show lists the items the text names with their live status (VM-1074)', async () => {
    const project = m.db.repos.projects.resolve('shop')!;
    const asked = m.db.repos.inbox.create({
      project_id: project.id,
      type: 'question',
      title: 'Which region?',
      options: [{ key: 'b', label: 'Frankfurt' }],
    });
    m.db.repos.inbox.update(asked.id, {
      status: 'answered',
      answer: { option: 'b', text: null, by: 'owner', at: '2026-12-06T20:24:00.000Z' },
    });
    const item = m.db.repos.inbox.create({
      project_id: project.id,
      type: 'question',
      title: 'Which bucket?',
      context: `The region was settled in ${asked.id}.`,
    });
    const res = await vibem(['inbox', 'show', item.id]);
    const out = res.out.join('\n');
    expect(out).toContain('names items (live):');
    expect(out).toContain(`  ${asked.id}: answered  b (Frankfurt)  by owner  2026-12-06 20:24 — "Which region?"`);
  });

  it('prompt ls lists the effective prompts: own and inherited global ones, with their scope', async () => {
    const put = await fetch(`${m.url}/api/v1/projects/shop/prompts/merge-rules`, {
      method: 'PUT',
      headers: { authorization: `Bearer ${m.owner}`, 'content-type': 'application/json' },
      body: JSON.stringify({ body: 'project merge rules' }),
    });
    expect(put.status).toBeLessThan(300);
    const res = await vibem(['prompt', 'ls', '-p', 'shop']);
    expect(res.code, res.err.join('\n')).toBe(0);
    const rows = res.out.map((l) => l.split(/ {2,}/).slice(0, 3).join(' '));
    // The project's own prompt and every global one it does not override (the seeded harness prompts).
    expect(rows).toContain('merge-rules v1 project');
    expect(rows).toContain('dev v1 global');
    expect(rows).toContain('design v1 global'); // VM-521: the seeded editable design prompt
    expect(rows.every((r) => / (global|project)$/.test(r))).toBe(true);
  });

  it('tool rollback takes an installed non-semver version (the test kit mock); update still needs semver', async () => {
    const res = await vibem(['tool', 'rollback', 'codex', '--version', 'mock', '--node', 'pi']);
    expect(res.code, res.err.join('\n')).toBe(0);
    expect(rollbacks).toEqual([['codex', 'mock']]);
    const update = await vibem(['tool', 'update', 'codex', '--version', 'mock', '--node', 'pi']);
    expect(update.code).not.toBe(0);
    expect(update.err.join('\n')).toMatch(/exact version/);
  });
});
