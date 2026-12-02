// Tool update items (task VM-488): retiring the per-tool items of earlier versions, the Update all answer.
import type { InboxItem, Job } from '@vibem/shared';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { memoryDb } from '../../test/db.js';
import type { MasterDatabase } from '../db/index.js';
import { onUpdateAll, retireToolItems, TOOL_UPDATES_AVAILABLE_KEY, UPDATE_ALL_OPTION } from './updates.js';

let db: MasterDatabase;
beforeEach(() => (db = memoryDb()));
afterEach(() => db.close());

const health = (key: string, nodeId: string) =>
  db.repos.inbox.create({ type: 'health', title: key, context: '', dedup_key: key, node_id: nodeId });

describe('tool update items (VM-488)', () => {
  it('retires the per-tool offers and failure items on start (every node) and per check (one node)', () => {
    const a = db.repos.nodes.create({ name: 'a', arch: 'arm64' });
    const b = db.repos.nodes.create({ name: 'b', arch: 'amd64' });
    const offerA = health(`tool-update:playwright@1.65.2@${a.id}`, a.id);
    const failB = health(`tool-update-failed:codex@0.180.0@${b.id}`, b.id);
    const offerB = health(`tool-update:playwright@1.65.2@${b.id}`, b.id);
    const other = health(`doctor:disk@${a.id}`, a.id);
    const grouped = health(`tool-update-failed@${a.id}`, a.id);
    expect(retireToolItems(db.repos, undefined, b.id)).toBe(2);
    expect([failB, offerB].map((i) => db.repos.inbox.get(i.id)?.status)).toEqual(['resolved', 'resolved']);
    expect(db.repos.inbox.get(offerA.id)?.status).toBe('open');
    expect(retireToolItems(db.repos, undefined)).toBe(1);
    expect(db.repos.inbox.get(offerA.id)?.context).toContain('not a health problem');
    // Other checks and the grouped failure item of this version stay.
    expect([other, grouped].map((i) => db.repos.inbox.get(i.id)?.status)).toEqual(['open', 'open']);
  });

  it('Update all queues an update_all check per connected node only for the owner’s answer on that item', () => {
    const node = db.repos.nodes.create({ name: 'pi', arch: 'arm64' });
    const queued: unknown[] = [];
    const deps = {
      jobs: {
        enqueue: (input: unknown) => {
          queued.push(input);
          return { job: { id: `J${queued.length}` } as Job, created: true };
        },
      },
      nodes: { connectedNodes: () => [node], protocolOf: () => 99 },
      repos: db.repos,
    };
    const item = db.repos.inbox.create({
      type: 'node',
      title: 'Tool updates available: 1 on pi',
      context: '',
      options: [{ key: UPDATE_ALL_OPTION, label: 'Update all' }],
      dedup_key: TOOL_UPDATES_AVAILABLE_KEY,
    });
    const answered = (by: string, option = UPDATE_ALL_OPTION) =>
      ({ ...item, status: 'answered', answer: { option, text: null, by, at: item.created_at } }) as InboxItem;
    expect(onUpdateAll(deps as never, answered('auto'))).toEqual([]);
    expect(onUpdateAll(deps as never, answered('owner', 'other'))).toEqual([]);
    expect(onUpdateAll(deps as never, { ...answered('owner'), dedup_key: 'x' })).toEqual([]);
    expect(onUpdateAll(deps as never, answered('owner'))).toHaveLength(1);
    expect(queued).toEqual([
      expect.objectContaining({
        kind: 'tool_update',
        node_id: node.id,
        params: { node_id: node.id, update_all: true },
      }),
    ]);
    expect(db.repos.inbox.get(item.id)?.status).toBe('resolved');
  });
});
