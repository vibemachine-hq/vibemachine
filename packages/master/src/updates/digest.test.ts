// The updates digest (task VM-486): one calm `update` item for every available tool/node update, silent text
// changes, self-resolving; automatic updates summarised per day; old per-tool/per-node health items folded in.
import type { Node, NodeOsUpdates } from '@vibem/shared';
import { afterEach, describe, expect, it } from 'vitest';
import { memoryDb } from '../../test/db.js';
import type { MasterDatabase } from '../db/index.js';
import { HealthItems } from '../inbox/health.js';
import {
  heldToolUpdates,
  NODE_UPDATE_FAILED_HOLD_MS,
  notesExcerpt,
  renderDigest,
  UpdateDigest,
  UPDATES_KEY,
} from './digest.js';

let db: MasterDatabase;
afterEach(() => db?.close());

const osUpdates = (count: number, checked = '2026-12-02T10:00:00.000Z'): NodeOsUpdates => ({
  checked_at: checked,
  manager: 'apt',
  source: 'host',
  count,
  security: 0,
  packages: [],
  reboot_required: false,
});

function setup(policy: Record<string, string> = { claude: 'notify', codex: 'notify', gh: 'notify' }) {
  db = memoryDb();
  db.repos.config.put({ tools: { policy } });
  const events: { type: string; summary?: string }[] = [];
  const digest = new UpdateDigest({
    repos: db.repos,
    events: { publish: (e: { type: string; summary?: string }) => void events.push(e) } as never,
    now: () => Date.parse('2026-12-02T12:00:00.000Z'),
    masterVersion: '0.4.0',
  });
  const node = (name: string, extra: Partial<Node> = {}) => {
    const n = db.repos.nodes.create({ name, url: `http://${name}`, arch: 'arm64' } as never);
    db.repos.nodes.update(n.id, { vibem_version: '0.4.0', ...extra } as never);
    return db.repos.nodes.get(n.id)!;
  };
  const check = (nodeId: string, tools: Record<string, [string, string]>) => {
    const job = db.repos.jobs.create({ kind: 'tool_update', scope: 'node', node_id: nodeId, created_by: 'system' });
    db.repos.jobs.update(job.id, {
      status: 'succeeded',
      result: {
        node_id: nodeId,
        tools: Object.fromEntries(
          Object.entries(tools).map(([t, [current, latest]]) => [
            t,
            { outcome: current === latest ? 'up_to_date' : 'notified', current, latest },
          ]),
        ),
      } as never,
    });
    return job;
  };
  const open = () => db.repos.inbox.list({ status: 'open' });
  return { digest, node, check, open, events };
}

describe('the first day after setup is quiet (VM-1869)', () => {
  it('no new updates item within 24 h of the owner setup; the armed re-check creates it when the day is over', () => {
    db = memoryDb();
    db.repos.config.put({ tools: { policy: { claude: 'notify' } } });
    let now = Date.parse('2026-12-13T10:00:00.000Z');
    const timers: { fn: () => void; at: number; cancelled: boolean }[] = [];
    const digest = new UpdateDigest({
      repos: db.repos,
      now: () => now,
      setupAt: () => '2026-12-13T09:55:00.000Z',
      timer: (fn, ms) => {
        const t = { fn, at: now + ms, cancelled: false };
        timers.push(t);
        return () => void (t.cancelled = true);
      },
    });
    const pi = db.repos.nodes.create({ name: 'pi', url: 'http://pi', arch: 'arm64' } as never);
    db.repos.nodes.update(pi.id, { last_heartbeat: { system: { updates: osUpdates(3) } } } as never);
    expect(digest.refresh()).toBeNull();
    expect(digest.refresh()).toBeNull();
    expect(db.repos.inbox.list({ status: 'open' })).toEqual([]);
    // One re-check, at the end of the first day.
    expect(timers).toHaveLength(1);
    expect(timers[0]!.at).toBeGreaterThanOrEqual(Date.parse('2026-12-14T09:55:00.000Z'));
    now = timers[0]!.at;
    timers[0]!.fn();
    const open = db.repos.inbox.list({ status: 'open' });
    expect(open).toHaveLength(1);
    expect(open[0]).toMatchObject({ type: 'update', dedup_key: UPDATES_KEY });
    expect(open[0]!.title).toContain('3 OS updates on pi');
    // Later refreshes keep the one item and arm nothing new.
    expect(digest.refresh()!.id).toBe(open[0]!.id);
    expect(timers).toHaveLength(1);
  });

  it('an install set up a day ago, or one without a setup time, gets the item at once; stop() cancels the re-check', () => {
    db = memoryDb();
    db.repos.config.put({ tools: { policy: { claude: 'notify' } } });
    const now = Date.parse('2026-12-13T10:00:00.000Z');
    let setup: string | null = '2026-12-12T09:00:00.000Z';
    const cancelled: boolean[] = [];
    const digest = new UpdateDigest({
      repos: db.repos,
      now: () => now,
      setupAt: () => setup,
      timer: () => () => void cancelled.push(true),
    });
    const pi = db.repos.nodes.create({ name: 'pi', url: 'http://pi', arch: 'arm64' } as never);
    db.repos.nodes.update(pi.id, { last_heartbeat: { system: { updates: osUpdates(2) } } } as never);
    expect(digest.quietUntil()).toBeNull();
    expect(digest.refresh()).not.toBeNull();
    setup = null;
    expect(digest.quietUntil()).toBeNull();
    setup = '2026-12-13T09:00:00.000Z';
    // An open item still follows inside the hold (only new ones wait).
    expect(digest.refresh()).not.toBeNull();
    db.repos.inbox.list({ status: 'open' }).forEach((i) => db.repos.inbox.update(i.id, { status: 'resolved' }));
    expect(digest.refresh()).toBeNull();
    digest.stop();
    expect(cancelled).toEqual([true]);
  });
});

describe('UpdateDigest (VM-486)', () => {
  it('3 tools on 2 nodes and OS updates are one calm update item, announced once', () => {
    const t = setup();
    const pi = t.node('pi');
    const deck = t.node('steamdeck');
    const tools = { claude: ['2.1.333', '2.1.334'], codex: ['0.179.0', '0.180.0'], gh: ['2.80.0', '2.81.0'] } as Record<
      string,
      [string, string]
    >;
    t.check(pi.id, tools);
    t.check(deck.id, tools);
    db.repos.nodes.update(pi.id, { last_heartbeat: { system: { updates: osUpdates(12) } } } as never);
    const item = t.digest.refresh()!;
    expect(t.open()).toHaveLength(1);
    expect(item).toMatchObject({ type: 'update', urgency: 'low', dedup_key: UPDATES_KEY, status: 'open' });
    expect(item.title).toBe(
      'Updates available: claude 2.1.334, codex 0.180.0, gh 2.81.0 on pi, steamdeck · 12 OS updates on pi',
    );
    expect(item.context).toContain(
      '- claude 2.1.333 → 2.1.334 on pi: `vibem tool update claude --node pi --version 2.1.334`',
    );
    expect(item.context).toContain(
      '- pi: 12 OS updates — apply on the machine: `sudo apt-get update && sudo apt-get upgrade`',
    );
    expect(t.events.filter((e) => e.type === 'inbox.created')).toHaveLength(1);
  });

  it('the text follows later checks without a new announcement and the item resolves when nothing is due', () => {
    const t = setup();
    const pi = t.node('pi');
    t.check(pi.id, { claude: ['2.1.333', '2.1.334'] });
    const first = t.digest.refresh()!;
    t.check(pi.id, { claude: ['2.1.333', '2.1.335'] });
    const second = t.digest.refresh()!;
    expect(second.id).toBe(first.id);
    expect(second.title).toBe('Updates available: claude 2.1.335 on pi');
    expect(t.events.filter((e) => e.type === 'inbox.created')).toHaveLength(1);
    // Installed by hand: gone at once, before the next check.
    expect(t.digest.toolChanged(pi.id, 'claude', '2.1.335')!.status).toBe('resolved');
    expect(t.open()).toEqual([]);
    expect(t.events.filter((e) => e.type === 'inbox.resolved')).toHaveLength(1);
  });

  it('only policy notify offers; a node cordoned for a protocol mismatch keeps its agent out of the digest', () => {
    const t = setup({ claude: 'auto', codex: 'notify' });
    const pi = t.node('pi', { vibem_version: '0.3.0' } as never);
    t.node('old', { vibem_version: '0.2.0', status: 'cordoned', cordon_reason: 'protocol_mismatch' } as never);
    t.check(pi.id, { claude: ['2.1.333', '2.1.334'], codex: ['0.179.0', '0.180.0'] });
    const item = t.digest.refresh()!;
    expect(item.title).toBe('Updates available: codex 0.180.0 on pi · node agent 0.3.0 (master 0.4.0) on pi');
    expect(item.context).toContain(`update the node agent: node page → Update (\`/nodes/${pi.id}\`)`);
  });

  it('no repeat agent offer while the last update to this build failed (VM-1620)', () => {
    const t = setup();
    let now = Date.parse('2026-12-11T09:00:00.000Z');
    let commit = 'c0ffee1';
    const digest = new UpdateDigest({
      repos: db.repos,
      now: () => now,
      masterVersion: '0.5.1',
      get masterCommit() {
        return commit;
      },
    });
    const deck = t.node('steamdeck', { vibem_version: '0.5.0' } as never);
    const update = (status: 'failed' | 'queued', target: Record<string, string>) => {
      const job = db.repos.jobs.create({
        kind: 'node.update',
        scope: 'node',
        node_id: deck.id,
        params: { node_id: deck.id, ...target },
        created_by: 'owner',
      });
      db.repos.jobs.update(job.id, {
        status,
        ...(status === 'failed' ? { ended_at: new Date(now).toISOString() } : {}),
      });
      return job;
    };
    expect(digest.refresh()!.title).toBe('Updates available: node agent 0.5.0 (master 0.5.1) on steamdeck');
    // The update to this build fails: the failed-update item covers it, the offer goes.
    update('failed', { target_commit: 'c0ffee1', target_version: '0.5.1' });
    expect(digest.failedUpdate(deck.id)).not.toBeNull();
    expect(digest.refresh()!.status).toBe('resolved');
    // Replay of 2026-12-11: three later checks (heartbeats, a restart) bring no item back.
    for (let i = 0; i < 3; i++) {
      now += 2 * 3_600_000;
      expect(digest.refresh()).toBeNull();
    }
    expect(t.open()).toEqual([]);
    // OS updates of the same node still show; only the agent part is held.
    db.repos.nodes.update(deck.id, { last_heartbeat: { system: { updates: osUpdates(2) } } } as never);
    expect(digest.refresh()!.title).toBe('Updates available: 2 OS updates on steamdeck');
    db.repos.nodes.update(deck.id, { last_heartbeat: null } as never);
    digest.refresh();
    // A newer master build brings it back.
    commit = 'beef002';
    expect(digest.refresh()!.title).toMatch(/node agent 0\.5\.0/);
    commit = 'c0ffee1';
    expect(digest.refresh()).toMatchObject({ status: 'resolved' });
    // So does a manual retry (a new job) …
    const retry = update('queued', { target_commit: 'c0ffee1' });
    expect(digest.refresh()!.title).toMatch(/node agent 0\.5\.0/);
    // … that fails again holds it anew, until the end of the hold.
    db.repos.jobs.update(retry.id, { status: 'failed', ended_at: new Date(now).toISOString() });
    expect(digest.refresh()).toMatchObject({ status: 'resolved' });
    now += NODE_UPDATE_FAILED_HOLD_MS;
    expect(digest.refresh()!.title).toMatch(/node agent 0\.5\.0/);
  });

  it('successful automatic updates: one resolved summary item per day, no announcement', () => {
    const t = setup();
    t.digest.applied({ name: 'pi' }, ['claude 2.1.333 → 2.1.334']);
    const item = t.digest.applied({ name: 'steamdeck' }, ['claude 2.1.333 → 2.1.334', 'codex 0.179.0 → 0.180.0'])!;
    const all = db.repos.inbox.list({ type: 'update' });
    expect(all).toHaveLength(1);
    expect(item).toMatchObject({ status: 'resolved', dedup_key: 'updates-applied:2026-12-02' });
    expect(item.title).toBe('Updated claude 2.1.333 → 2.1.334 on pi, steamdeck; codex 0.179.0 → 0.180.0 on steamdeck');
    expect(t.events.filter((e) => e.type === 'inbox.created')).toEqual([]);
    expect(t.events.filter((e) => e.type === 'updates.applied')).toHaveLength(2);
    expect(t.digest.applied({ name: 'pi' }, [])).toBeNull();
  });

  it('open per-tool and per-node health notices from before are folded into the digest; failures stay', () => {
    const t = setup();
    const pi = t.node('pi');
    t.check(pi.id, { claude: ['2.1.333', '2.1.334'] });
    const health = new HealthItems({ repos: db.repos });
    for (const key of [
      `tool-update:claude@2.1.334@${pi.id}`,
      `node-updates:${pi.id}`,
      `tool-update-failed:codex@0.180.0@${pi.id}`,
    ]) {
      health.raise({ key, title: key, context: 'x' });
    }
    expect(t.digest.foldLegacy()).toBe(2);
    expect(t.open().map((i) => [i.type, i.dedup_key])).toEqual(
      expect.arrayContaining([
        ['update', UPDATES_KEY],
        ['health', `tool-update-failed:codex@0.180.0@${pi.id}`],
      ]),
    );
    expect(t.open()).toHaveLength(2);
  });

  it('renders nothing when nothing is due', () => {
    expect(renderDigest([], [])).toBeNull();
  });
});

describe('held tool updates (VM-1266)', () => {
  it('groups the offers per tool and version with their nodes, newer versions first', () => {
    const t = setup();
    const pi = t.node('pi');
    const deck = t.node('steamdeck');
    const box = t.node('box');
    t.check(deck.id, { codex: ['0.141.0', '0.142.1'], claude: ['2.1.333', '2.1.333'] });
    t.check(pi.id, { codex: ['0.140.0', '0.142.1'] });
    t.check(box.id, { codex: ['0.141.0', '0.143.0'] });
    const held = heldToolUpdates(t.digest.offers());
    expect(held.map((h) => [h.tool, h.latest, h.nodes.map((n) => `${n.node_name} ${n.current}`)])).toEqual([
      ['codex', '0.143.0', ['box 0.141.0']],
      ['codex', '0.142.1', ['pi 0.140.0', 'steamdeck 0.141.0']],
    ]);
    expect(held[0]!.checked_at).toMatch(/^\d{4}-/);
  });

  it('a skipped version (tools.skip) is held no more; a newer one is offered again', () => {
    const t = setup();
    const pi = t.node('pi');
    t.check(pi.id, { codex: ['0.141.0', '0.142.1'], claude: ['2.1.333', '2.1.334'] });
    db.repos.config.put({ tools: { policy: { claude: 'notify', codex: 'notify' }, skip: { codex: '0.142.1' } } });
    expect(t.digest.offers().map((o) => o.tool)).toEqual(['claude']);
    expect(t.digest.refresh()!.title).toBe('Updates available: claude 2.1.334 on pi');
    t.check(pi.id, { codex: ['0.141.0', '0.143.0'] });
    expect(t.digest.offers().map((o) => `${o.tool} ${o.latest}`)).toEqual(['codex 0.143.0']);
  });
});

describe('UpdateDigest: the master release (VM-1334)', () => {
  const release = {
    version: '0.5.0',
    tag: 'v0.5.0',
    channel: 'stable' as const,
    kind: 'release' as const,
    nightly: null,
    commit: null,
    published_at: '2026-12-08T10:00:00Z',
    notes: '- notes',
    url: 'https://github.com/vibemachine-hq/vibemachine/releases/tag/v0.5.0',
  };

  it('a newer master release leads the one Updates item, with tool offers after it', () => {
    const d = renderDigest(
      [{ tool: 'claude', current: '2.1.333', latest: '2.1.334', node_id: 'n', node_name: 'pi', checked_at: 'x' }],
      [],
      { current: '0.4.0', release },
    )!;
    expect(d.title).toBe('Updates available: VibeMachine v0.5.0 · claude 2.1.334 on pi');
    expect(d.context.split('\n')[0]).toBe('VibeMachine v0.4.0 → v0.5.0 (channel stable, published 2026-12-08).');
    expect(d.context).not.toContain('Update now');
    expect(d.context).toContain('Install it the way this master was deployed');
    expect(d.context).toContain('Release: https://github.com/vibemachine-hq/vibemachine/releases/tag/v0.5.0');
    expect(d.context).toContain('\n\nTools (policy');
  });

  it('with the command that installs it (VM-1582)', () => {
    const d = renderDigest([], [], { current: '0.4.0', release, command: 'deploy.sh --tag v0.5.0' })!;
    expect(d.context).toContain('Install it on the host with: `deploy.sh --tag v0.5.0`');
    expect(d.context).toContain('never updates itself');
  });

  it('a nightly says its channel and date (VM-1360)', () => {
    const nightly = {
      ...release,
      version: '0.5.1-nightly.20261209',
      tag: '0.5.1-nightly.20261209',
      channel: 'prerelease' as const,
      kind: 'nightly' as const,
      nightly: '2026-12-09',
      url: null,
    };
    const d = renderDigest([], [], { current: '0.5.0', release: nightly })!;
    expect(d.title).toBe('Updates available: VibeMachine nightly 0.5.1-nightly.20261209');
    expect(d.context.split('\n')[0]).toBe(
      'VibeMachine v0.5.0 → nightly 0.5.1-nightly.20261209 (channel prerelease, nightly of 2026-12-09).',
    );
  });

  it('carries the start of the release notes, without the install instructions (VM-1477)', () => {
    const notes = [
      'Changes since v0.5.0.',
      '',
      '### Features',
      '',
      ...Array.from({ length: 14 }, (_, i) => `- feature ${i} (VM-${i})`),
      '',
      '## Install or update',
      '',
      'curl …',
    ].join('\n');
    const d = renderDigest([], [], {
      current: '0.5.0',
      release: { ...release, tag: 'v0.5.1', version: '0.5.1', notes },
    })!;
    const after = d.context.split('What changed in v0.5.1:\n\n')[1]!.split('\n');
    expect(after.slice(0, 3)).toEqual(['Changes since v0.5.0.', '### Features', '- feature 0 (VM-0)']);
    expect(after[13]).toBe(''); // then the closing line
    expect(after[12]).toBe('… 4 more lines in Settings › Updates & backups.');
    expect(d.context).not.toContain('Install or update');
    expect(notesExcerpt('- one\n\n## Install or update\n\ncurl')).toEqual(['- one']);
    expect(notesExcerpt(null)).toEqual([]);
  });

  it('opens one calm item for the release alone and resolves it when it is gone', () => {
    db = memoryDb();
    let due: { current: string; release: typeof release } | null = { current: '0.4.0', release };
    const digest = new UpdateDigest({ repos: db.repos, master: () => due });
    const item = digest.refresh()!;
    expect(item).toMatchObject({ type: 'update', urgency: 'low', dedup_key: UPDATES_KEY, status: 'open' });
    expect(item.title).toBe('Updates available: VibeMachine v0.5.0');
    due = null;
    expect(digest.refresh()!.status).toBe('resolved');
  });
});
