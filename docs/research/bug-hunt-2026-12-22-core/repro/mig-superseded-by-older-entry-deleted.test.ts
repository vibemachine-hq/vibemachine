// VM-2222: `vibem memory supersede <new> <old>…` (VM-1938) and `PATCH superseded_by` can replace an entry by one that was
// written long ago. memory/retention.ts `retiredAt` counts a superseded entry's retention from the day its REPLACEMENT WAS
// WRITTEN, so an entry superseded today by one older than `memory.retired_delete_days` is deleted by the next daily gc.
// Expected: SPEC §4.10 "Retired entries (superseded or stale) are deleted `memory.retired_delete_days` (default 90) after
// they were retired".
import type { Project } from '@vibem/shared';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createMasterDatabase, type MasterDatabase } from '../../../../packages/master/src/db/index.js';
import { EventBus } from '../../../../packages/master/src/events/index.js';
import { memoryRetentionSweep } from '../../../../packages/master/src/memory/retention.js';
import { MemoryService } from '../../../../packages/master/src/memory/service.js';

const DAY = 86_400_000;
const OWNER = { kind: 'owner', actor: 'owner' } as const;
let mdb: MasterDatabase;
let project: Project;
let now: number;
let memory: MemoryService;
let bus: EventBus;

beforeEach(() => {
  now = Date.parse('2026-06-01T12:00:00.000Z');
  let step = 0;
  mdb = createMasterDatabase({ path: ':memory:', clock: () => now + (step++ % 1000), template: true });
  project = mdb.repos.projects.create({ slug: 'demo', name: 'Demo' });
  bus = new EventBus({ repos: mdb.repos, transaction: mdb.transaction });
  memory = new MemoryService({ db: mdb, now: () => now, events: bus });
});
afterEach(() => mdb.close());

const gc = () => memoryRetentionSweep({ repos: mdb.repos, now: () => now, events: bus }, (fn) => mdb.transaction(fn));
const add = (title: string) => memory.create(project, { kind: 'decision', title, body: title, keep: true }, OWNER);

describe('an entry superseded today', () => {
  it.each(['vibem memory supersede', 'PATCH superseded_by'])('stays for retired_delete_days (%s)', (how) => {
    const kept = add('Money is stored as integer cents');
    now += 60 * DAY;
    const twin = add('Store money as cents, with the rounding rules of the tax office');
    now += 40 * DAY; // day 100: the owner tidies up and keeps the older entry
    if (how === 'PATCH superseded_by') memory.update(twin, { superseded_by: kept.id }, OWNER);
    else memory.supersede(kept, [twin.id], OWNER);
    expect(mdb.repos.memory.get(twin.id)?.superseded_by).toBe(kept.id);

    now += DAY; // the next daily gc
    const swept = gc();
    expect(mdb.repos.memory.get(twin.id), `gc deleted ${swept.deleted} entry retired 1 day ago`).toBeDefined();
  });

  it('control: superseded by an entry written that day it stays 90 days, then goes', () => {
    const old = add('Money is a float');
    now += 100 * DAY;
    const fresh = add('Money is stored as integer cents');
    memory.supersede(fresh, [old.id], OWNER);
    now += DAY;
    gc();
    expect(mdb.repos.memory.get(old.id)).toBeDefined();
    now += 91 * DAY;
    gc();
    expect(mdb.repos.memory.get(old.id)).toBeUndefined();
  });
});
