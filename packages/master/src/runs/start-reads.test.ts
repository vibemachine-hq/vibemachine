// A run start reads a bounded part of the project's history (VM-3081): with 1800 runs and 3000 inbox items every start,
// also a refused one, blocked the event loop for over 400 ms.
import { randomBytes } from 'node:crypto';
import type { Run } from '@vibem/shared';
import { expect, it, vi } from 'vitest';
import { memoryDb } from '../../test/db.js';
import { AccountService } from '../accounts/index.js';
import { SecretVault } from '../secrets/vault.js';
import { MEMORY_DEFAULT_WINDOW, measuredMemory, measuredStatuses } from './memory-stats.js';
import { RunService } from './service.js';

it('reads the newest runs only and keeps the measured memory default', async () => {
  const db = memoryDb();
  try {
    const vault = new SecretVault({ repos: db.repos, key: randomBytes(32) });
    vault.put({ name: 'CLAUDE_SETUP_TOKEN', value: 'sk-ant-oat01-abcdef' }); // secret-scan: allow (fake)
    const accounts = new AccountService({ db, repos: db.repos, vault });
    accounts.create({ provider: 'claude', name: 'a', kind: 'subscription', secret: 'CLAUDE_SETUP_TOKEN' }, 'o');
    const project = db.repos.projects.create({ slug: 'p', name: 'P' });
    const node = db.repos.nodes.create({ name: 'n', arch: 'arm64' });
    db.repos.nodes.update(node.id, {
      status: 'ready',
      last_heartbeat: {
        at: new Date().toISOString(),
        cpus: 8,
        load: [0, 0, 0],
        ram: { total_mb: 32768, free_mb: 30000 },
      },
    } as never);
    for (let i = 0; i < 130; i++) {
      const r = db.repos.runs.create({
        project_id: project.id,
        mode: 'dev',
        provider: 'claude',
        model: 'm',
        effort: 'low',
        node_id: node.id,
      });
      db.repos.runs.update(r.id, {
        status: i % 10 ? 'succeeded' : 'idle',
        // Ended in another order than created, some never.
        ended_at: i % 10 ? new Date(Date.parse('2027-01-01') + ((i * 37) % 130) * 60_000).toISOString() : null,
        resources_used: { peak_memory_mb: 1000 + i * 10, oom: false } as never,
      });
    }
    const all = db.repos.runs.list({ project_id: project.id });
    const newest = db.repos.runs.newestMeasured(project.id, 'dev', measuredStatuses(), MEMORY_DEFAULT_WINDOW);
    expect(newest).toHaveLength(MEMORY_DEFAULT_WINDOW);
    expect(measuredMemory(newest, 'dev')).toEqual(measuredMemory(all, 'dev'));

    const svc = new RunService({ db, repos: db.repos, accounts, connectedNodes: () => db.repos.nodes.list() });
    const task = db.repos.tasks.create({ project_id: project.id, title: 'T' });
    const list = vi.spyOn(db.repos.runs, 'list');
    const inbox = vi.spyOn(db.repos.inbox, 'list');
    const run = await svc.start(project, { mode: 'dev', task: task.id }, 'owner');
    expect(run.node_id).toBe(node.id);
    const ended = (r: Run) => measuredStatuses().includes(r.status);
    for (const r of list.mock.results) expect((r.value as Run[]).filter(ended).length).toBeLessThan(all.length);
    for (const [filter] of inbox.mock.calls) if (filter?.status === 'answered') expect(filter.type).toBe('limit');
  } finally {
    db.close();
  }
});
