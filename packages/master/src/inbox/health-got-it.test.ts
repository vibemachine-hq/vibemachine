/**
 * "Got it" keeps a health check quiet until its condition clears, at most 24 h (SPEC §17.37, VM-447); the next failure is
 * a new episode. Callers that looked for an open item first never ended the quiet time, as the acknowledged one is not
 * open (VM-2372, found by bug hunt VM-2222): the health watch, the usage-limit wait, automations (test/automation-got-it)
 * and the outage of the master, which is over when its item appears.
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { InboxItem, WatchdogEvent } from '@vibem/shared';
import type { MasterDatabase } from '../db/index.js';
import { HealthWatch } from '../doctor/watch.js';
import { HealthEvents } from './health-events.js';
import { HealthItems } from './health.js';
import { MasterDownItems } from './master-down.js';
import { InboxService } from './service.js';
import { TaskService } from '../tasks/service.js';
import { memoryDb } from '../../test/db.js';

let mdb: MasterDatabase;
let inbox: InboxService;
let node: string;
let project: string;
const clock = { now: 0 };
const now = () => clock.now;
const at = (iso: string) => void (clock.now = Date.parse(iso));

beforeEach(() => {
  mdb = memoryDb();
  inbox = new InboxService({ db: mdb, tasks: new TaskService({ db: mdb }), now });
  node = mdb.repos.nodes.create({ name: 'pi', arch: 'arm64' } as never).id;
  project = mdb.repos.projects.create({ slug: 'shop', name: 'Shop' }).id;
});
afterEach(() => mdb.close());

const openItems = () => mdb.repos.inbox.list({ status: 'open', type: 'health' }) as InboxItem[];

describe('a check of the health watch', () => {
  /** The connection of the node, failing or not, as the watch sees it on one tick (every 2 minutes). */
  let watch: HealthWatch;
  let status: 'ok' | 'fail';
  beforeEach(() => {
    watch = new HealthWatch({
      deps: { now, version: 't', dataDir: null },
      repos: mdb.repos,
      checks: [
        {
          id: 'node',
          title: 'Node connection',
          run: () => [
            {
              id: 'node.connection',
              title: 'Node connection',
              status,
              detail: `the node is ${status}`,
              fix: null,
              scope: 'node' as const,
              node_id: node,
              node_name: 'pi',
            },
          ],
        },
      ],
    } as never);
  });
  const ticks = async (from: string, s: 'ok' | 'fail') => {
    at(from);
    status = s;
    for (let i = 0; i < 5; i++, clock.now += 120_000) await watch.tick();
  };

  it('control: a failure after a recovery is reported when nobody pressed "Got it"', async () => {
    await ticks('2026-12-22T02:00:00.000Z', 'fail');
    expect(openItems()).toHaveLength(1);
    await ticks('2026-12-22T07:30:00.000Z', 'ok');
    expect(openItems()).toHaveLength(0);
    await ticks('2026-12-22T14:00:00.000Z', 'fail');
    expect(openItems()).toHaveLength(1);
  });

  it('a failure after a recovery is reported also after "Got it" on the first', async () => {
    await ticks('2026-12-22T02:00:00.000Z', 'fail');
    at('2026-12-22T07:00:00.000Z');
    inbox.acknowledge(openItems()[0]!, 'owner');
    await ticks('2026-12-22T07:02:00.000Z', 'fail');
    expect(openItems()).toHaveLength(0); // still the same failure: quiet, as it should be
    await ticks('2026-12-22T07:30:00.000Z', 'ok');
    await ticks('2026-12-22T14:00:00.000Z', 'fail');
    expect(openItems().map((i) => i.title)).toEqual(['Node connection (pi): failing']);
  });
});

describe('HealthItems: the episode after "Got it"', () => {
  const health = () => new HealthItems({ repos: mdb.repos, now });
  const raise = () => health().raise({ key: 'k:1', title: 'Broken', context: 'why' });
  beforeEach(() => at('2026-12-22T02:00:00.000Z'));

  it('lists open and acknowledged items; a recovery ends the quiet time', () => {
    const { item } = raise();
    expect(
      health()
        .episodesWith('k:')
        .map((i) => i.id),
    ).toEqual([item.id]);
    inbox.acknowledge(item, 'owner');
    expect(health().open('k:1')).toBeUndefined();
    expect(health().episode('k:1')?.id).toBe(item.id);
    expect(
      health()
        .episodesWith('k:')
        .map((i) => i.id),
    ).toEqual([item.id]);
    expect(raise().muted).toBe(true);
    // Facts read before the failure say nothing about it (VM-352).
    health().resolve('k:1', undefined, { openedBefore: Date.parse(item.created_at) });
    expect(raise().muted).toBe(true);
    health().resolve('k:1');
    expect(health().episodesWith('k:')).toEqual([]);
    expect(raise().created).toBe(true);
  });

  it('a mute the owner sets after "Got it" outlasts the recovery', () => {
    const { item } = raise();
    const done = inbox.acknowledge(item, 'owner');
    inbox.mute(done, 7 * 24 * 60, 'owner');
    expect(health().episode('k:1')).toBeUndefined();
    health().resolve('k:1');
    expect(raise().muted).toBe(true);
  });
});

describe('the outage of the master', () => {
  /** An outage of half an hour from `from`, reported when the master is back; no channel reached the owner. */
  const outage = (from: string): void => {
    const start = Date.parse(from);
    const end = new Date(start + 30 * 60_000).toISOString();
    at(end);
    new MasterDownItems({ repos: mdb.repos, now }).record(node, [
      {
        id: `wd-${from}`,
        kind: 'master_unreachable',
        started_at: from,
        detected_at: new Date(start + 180_000).toISOString(),
        ended_at: end,
        reason: 'connect failed',
        pushed: ['local'],
        errors: [],
      } as WatchdogEvent,
    ]);
  };

  it('control: is reported', () => {
    outage('2026-12-22T02:00:00.000Z');
    expect(openItems().map((i) => i.title)).toEqual(['The master was unreachable for 30 min']);
  });

  it('a second one is reported after "Got it" on the first', () => {
    outage('2026-12-22T02:00:00.000Z');
    at('2026-12-22T07:00:00.000Z');
    inbox.acknowledge(openItems()[0]!, 'owner');
    outage('2026-12-22T14:00:00.000Z');
    expect(openItems().map((i) => i.title)).toEqual(['The master was unreachable for 30 min']);
  });

  it('the acknowledged outage reported again (a lost ack) stays quiet', () => {
    outage('2026-12-22T02:00:00.000Z');
    inbox.acknowledge(openItems()[0]!, 'owner');
    outage('2026-12-22T02:00:00.000Z');
    expect(openItems()).toEqual([]);
  });
});

describe('a wait for usage limits', () => {
  const ended = (status: 'limited' | 'succeeded', project_id = project) =>
    new HealthEvents({ repos: mdb.repos, now }).onEvent({
      type: 'run.ended',
      data: { run: { id: `R-${clock.now}`, project_id, mode: 'dev', provider: 'claude', status } },
    });

  it('control: a second wait is reported when the first one ended by itself', () => {
    at('2026-12-22T02:00:00.000Z');
    ended('limited');
    at('2026-12-22T05:00:00.000Z');
    ended('succeeded');
    at('2026-12-22T14:00:00.000Z');
    ended('limited');
    expect(openItems()).toHaveLength(1);
  });

  it('a second wait is reported after "Got it" on the first and runs that got through', () => {
    at('2026-12-22T02:00:00.000Z');
    ended('limited');
    inbox.acknowledge(openItems()[0]!, 'owner');
    at('2026-12-22T05:00:00.000Z');
    ended('succeeded');
    at('2026-12-22T14:00:00.000Z');
    ended('limited');
    expect(openItems()).toHaveLength(1);
  });

  it('after "Got it" the quiet time lasts until every waiting project got through', () => {
    const other = mdb.repos.projects.create({ slug: 'blog', name: 'Blog' }).id;
    at('2026-12-22T02:00:00.000Z');
    ended('limited');
    inbox.acknowledge(openItems()[0]!, 'owner');
    ended('limited', other); // joins the acknowledged wait
    ended('succeeded');
    ended('limited', other);
    expect(openItems()).toEqual([]);
    ended('succeeded', other);
    ended('limited', other);
    expect(openItems()).toHaveLength(1);
  });
});
