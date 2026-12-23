/**
 * VM-2222: "Got it" keeps a health check quiet until its condition clears (at most 24 h). The quiet time ends with
 * `HealthItems.resolve(key)`, but these callers look for an OPEN item first and the acknowledged one is not open: the
 * health watch (disks, nodes, backups, accounts, …), the wait for usage limits, a failing automation (second file).
 * The outage of the master is over when its item appears and nobody resolves it at all. So after "Got it" the next
 * failure within 24 h makes no item, although the check recovered in between.
 * Expected: SPEC §17.37 "Got it" (VM-447): "the next failure is a new episode and raises again" once the condition cleared;
 * master-down: "one item per open episode, later reports … are appended to it".
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { InboxItem, WatchdogEvent } from '@vibem/shared';
import type { MasterDatabase } from '../../../../packages/master/src/db/index.js';
import { HealthWatch } from '../../../../packages/master/src/doctor/watch.js';
import { HealthEvents } from '../../../../packages/master/src/inbox/health-events.js';
import { MasterDownItems } from '../../../../packages/master/src/inbox/master-down.js';
import { InboxService } from '../../../../packages/master/src/inbox/service.js';
import { TaskService } from '../../../../packages/master/src/tasks/service.js';
import { memoryDb } from '../../../../packages/master/test/db.js';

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
});

describe('a wait for usage limits', () => {
  const ended = (status: 'limited' | 'succeeded') =>
    new HealthEvents({ repos: mdb.repos, now }).onEvent({
      type: 'run.ended',
      data: { run: { id: `R-${clock.now}`, project_id: project, mode: 'dev', provider: 'claude', status } },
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
});
