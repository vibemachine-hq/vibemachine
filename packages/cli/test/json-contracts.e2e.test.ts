// `--json` contracts (task VM-862, docs/COMPATIBILITY.md): each main command's JSON output matches its schema (live,
// against a test master), and the schema stays backward compatible with the committed baseline
// `packages/cli/contracts/<command>.v<n>.json`. `VIBEM_UPDATE_CONTRACTS=1` writes missing baselines (and refreshes
// compatible ones); a breaking change is never written over — it needs a new contract version.
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { main } from '../src/index.js';
import { fakeIO } from './io.js';
import { breakingChanges } from './json-compat.js';
import { contractFile, contractSchema, JSON_CONTRACTS } from './json-contracts.js';
import { startTestMaster, type TestMaster } from './master.js';

const DIR = new URL('../contracts/', import.meta.url);
const UPDATE = process.env.VIBEM_UPDATE_CONTRACTS === '1';

describe('JSON output contracts: baselines (task VM-862)', () => {
  for (const c of JSON_CONTRACTS) {
    it(`${c.command} v${c.version} is backward compatible with its baseline`, () => {
      const file = new URL(contractFile(c), DIR);
      const current = contractSchema(c);
      if (!existsSync(file)) {
        if (!UPDATE) throw new Error(`no baseline ${contractFile(c)}: run VIBEM_UPDATE_CONTRACTS=1 on this test`);
        mkdirSync(DIR, { recursive: true });
        writeFileSync(file, `${JSON.stringify(current, null, 2)}\n`);
        return;
      }
      const baseline = JSON.parse(readFileSync(file, 'utf8')) as Record<string, unknown>;
      const breaking = breakingChanges(baseline, current);
      expect(
        breaking,
        `breaking change in vibem ${c.command} --json: add v${c.version + 1} with a deprecation window instead`,
      ).toEqual([]);
      if (UPDATE) writeFileSync(file, `${JSON.stringify(current, null, 2)}\n`);
    });
  }

  it('every main command group has contracts', () => {
    const groups = new Set(JSON_CONTRACTS.map((c) => c.command.split(' ')[0]));
    for (const g of ['task', 'run', 'inbox', 'memory', 'node', 'config']) expect(groups, g).toContain(g);
  });
});

describe('JSON output contracts: live output (task VM-862)', () => {
  let m: TestMaster;
  const ids: Record<string, string> = {};
  beforeAll(async () => {
    m = await startTestMaster();
    const p = m.db.repos.projects.create({ slug: 'contracts', name: 'Contracts' });
    const node = m.db.repos.nodes.create({ name: 'pi', url: 'http://pi', arch: 'arm64' } as never);
    const run = m.db.repos.runs.create({
      project_id: p.id,
      mode: 'dev',
      provider: 'claude',
      model: 'm',
      effort: 'low',
      status: 'running',
    } as never);
    const item = m.db.repos.inbox.create({ project_id: p.id, type: 'question', title: 'Which port?' });
    m.db.repos.memory.create({ project_id: p.id, kind: 'decision', title: 'A decision', source: 'owner' });
    Object.assign(ids, { project: p.slug, node: node.id, run: run.id, inbox: item.id });
  });
  afterAll(async () => {
    await m.close();
  });

  async function json(argv: string[]): Promise<unknown> {
    const io = fakeIO({ env: { VIBEM_API: m.url, VIBEM_TOKEN: m.owner, VIBEM_PROJECT: ids.project! } });
    const code = await main([...argv, '--json'], io);
    expect(code, io.stderr.join('\n')).toBe(0);
    return JSON.parse(io.stdout.join('\n'));
  }

  it('each contract command prints output its schema accepts', async () => {
    const added = (await json(['task', 'add', 'Contract task'])) as { key: string };
    const argv: Record<string, string[]> = {
      'task ls': ['task', 'ls'],
      'task show': ['task', 'show', added.key],
      'task add': ['task', 'add', 'Another task', '-d', 'body'],
      'task set': ['task', 'set', added.key, '--title', 'Renamed', '-m', 'clearer'],
      'run ls': ['run', 'ls'],
      'run show': ['run', 'show', ids.run!],
      'inbox ls': ['inbox', 'ls'],
      'inbox show': ['inbox', 'show', ids.inbox!],
      'memory search': ['memory', 'search'],
      'memory add': ['memory', 'add', 'A fact', '--kind', 'fact'],
      'node ls': ['node', 'ls'],
      'node show': ['node', 'show', ids.node!],
      'config get': ['config', 'get'],
    };
    for (const c of JSON_CONTRACTS) {
      expect(argv[c.command], `a live call for ${c.command}`).toBeDefined();
      const out = await json(argv[c.command]!);
      const parsed = c.schema.safeParse(out);
      expect(parsed.success ? [] : parsed.error.issues.slice(0, 5), c.command).toEqual([]);
      if (c.command.endsWith(' ls') || c.command === 'memory search') {
        expect((out as { items: unknown[] }).items.length, `${c.command} lists something`).toBeGreaterThan(0);
      }
    }
  });
});
