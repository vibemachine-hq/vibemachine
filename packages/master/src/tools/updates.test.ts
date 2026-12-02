// Tool update items (task VM-488): retiring the per-version failure items of earlier versions. Offers are folded into
// the updates digest (VM-486) and Update all is POST /updates/apply (covered by test/node-tools.e2e.test.ts).
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { memoryDb } from '../../test/db.js';
import type { MasterDatabase } from '../db/index.js';
import { retireToolItems } from './updates.js';

let db: MasterDatabase;
beforeEach(() => (db = memoryDb()));
afterEach(() => db.close());

const health = (key: string, nodeId: string) =>
  db.repos.inbox.create({ type: 'health', title: key, context: '', dedup_key: key, node_id: nodeId });

describe('tool update items (VM-488)', () => {
  it('retires the per-version failure items on start (every node) and per check (one node)', () => {
    const a = db.repos.nodes.create({ name: 'a', arch: 'arm64' });
    const b = db.repos.nodes.create({ name: 'b', arch: 'amd64' });
    const failA = health(`tool-update-failed:playwright@1.65.2@${a.id}`, a.id);
    const failB = health(`tool-update-failed:codex@0.180.0@${b.id}`, b.id);
    const failB2 = health(`tool-update-failed:claude@2.1.334@${b.id}`, b.id);
    const other = health(`doctor:disk@${a.id}`, a.id);
    const grouped = health(`tool-update-failed@${a.id}`, a.id);
    expect(retireToolItems(db.repos, undefined, b.id)).toBe(2);
    expect([failB, failB2].map((i) => db.repos.inbox.get(i.id)?.status)).toEqual(['resolved', 'resolved']);
    expect(db.repos.inbox.get(failA.id)?.status).toBe('open');
    expect(retireToolItems(db.repos, undefined)).toBe(1);
    expect(db.repos.inbox.get(failA.id)?.context).toContain('grouped tool update failure item');
    // Other checks and the per-node failure item stay.
    expect([other, grouped].map((i) => db.repos.inbox.get(i.id)?.status)).toEqual(['open', 'open']);
  });
});
