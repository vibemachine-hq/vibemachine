// The side-mode placement item (task VM-770): its text, and one urgent health item per episode through HealthItems.
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { memoryDb } from '../../test/db.js';
import type { MasterDatabase } from '../db/index.js';
import { HealthItems } from '../inbox/health.js';
import { sideStuckItem, sideStuckKey } from './side-stuck.js';

let db: MasterDatabase;
beforeEach(() => {
  db = memoryDb();
});
afterEach(() => db.close());

const reason =
  'design run: no node can take the run: master: design runs not allowed (node setting runtime.allowed_modes); ' +
  'steamdeck: design runs not allowed (node setting runtime.allowed_modes)';

describe('sideStuckItem', () => {
  it('names the mode, the reason, the waiting tasks, the held parents and the allowed_modes fix', () => {
    const item = sideStuckItem({
      project: { id: 'P1', name: 'VibeMachine' },
      mode: 'design',
      reason,
      since: Date.parse('2026-12-05T10:00:00Z'),
      waiting: ['VM-712'],
      parents: ['VM-425 (waits for VM-712)'],
    });
    expect(item.key).toBe('placement:P1:design');
    expect(item.title).toBe('Design runs cannot start in VibeMachine');
    expect(item.context).toContain('Since 2026-12-05 10:00 UTC no design run of VibeMachine could start');
    expect(item.context).not.toMatch(/\d{2}:\d{2}:\d{2}\.\d{3}Z/);
    expect(item.context).toContain(`> ${reason}`);
    expect(item.context).toContain('Waiting design tasks: VM-712.');
    expect(item.context).toContain('Parents held back by them: VM-425 (waits for VM-712).');
    expect(item.context).toContain(
      "Fix: allow design runs on a node (node page → Placement → Allowed modes), or change the task's type.",
    );
    expect(item.context).toContain('resolves itself when a design run of the project starts or no ready design task');
  });

  it('other refusals get the generic fix; long task lists are cut', () => {
    const item = sideStuckItem({
      project: { id: 'P1', name: 'X' },
      mode: 'research',
      reason: 'research run: no node can take the run: pi: labels: needs gpu=true',
      since: 0,
      waiting: Array.from({ length: 12 }, (_, i) => `X-${i + 1}`),
      parents: [],
    });
    expect(item.title).toBe('Research runs cannot start in X');
    expect(item.context).toContain('X-10 and 2 more.');
    expect(item.context).not.toContain('Parents held back');
    expect(item.context).toContain('Fix: give a node what the run needs');
  });

  it('raised through HealthItems: one open urgent item per episode, resolved by its key', () => {
    const p = db.repos.projects.create({ slug: 'vm', name: 'VibeMachine' } as never);
    const health = new HealthItems({ repos: db.repos });
    const raise = () =>
      health.raise({
        ...sideStuckItem({ project: p, mode: 'design', reason, since: 0, waiting: ['VM-712'], parents: [] }),
        project_id: p.id,
        urgency: 'urgent',
      });
    expect(raise().created).toBe(true);
    expect(raise().created).toBe(false);
    const open = db.repos.inbox.list({ status: 'open', type: 'health' });
    expect(open).toHaveLength(1);
    expect(open[0]).toMatchObject({ urgency: 'urgent', dedup_key: sideStuckKey(p.id, 'design') });
    health.resolve(sideStuckKey(p.id, 'design'), 'a design run started');
    expect(db.repos.inbox.list({ status: 'open', type: 'health' })).toHaveLength(0);
  });
});
