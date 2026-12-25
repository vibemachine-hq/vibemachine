// Phone status strip (VM-1626): every listed state maps to a strip item with its words and its sheet action.
import { renderToString } from 'react-dom/server';
import { StaticRouter } from 'react-router';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { SchedulerStatus } from '@vibem/shared';
import { StatusStrip } from './StatusStrip.js';
import { globalStatusItems, projectStatusItems, sortStatus, stripText, type StatusItem } from './status.js';

const NOW = Date.parse('2026-12-12T01:00:00Z');
type Entry = SchedulerStatus['projects'][number];
const entry = (e: Partial<Entry>): Entry =>
  ({ project_id: 'P', slug: 'shop', state: 'idle', reason: 'no ready task', ...e }) as Entry;
const project = (over: Partial<Parameters<typeof projectStatusItems>[0]> = {}) =>
  projectStatusItems({
    slug: 'shop',
    entry: undefined,
    schedulerOff: false,
    schedulerReason: null,
    down: [],
    liveRuns: 0,
    draining: false,
    blocker: null,
    held: null,
    pausePoints: 0,
    now: NOW,
    ...over,
  });
const keys = (items: StatusItem[]) => items.map((i) => i.key);

describe('globalStatusItems', () => {
  const on = { setting: 'on' as const, locked_by: null };
  it('nothing unusual: no items, so no strip', () => {
    expect(globalStatusItems({ live: 'live', update: 'current', scheduler: on, showScheduler: true })).toEqual([]);
  });

  it('reconnecting, an update (reload) and the scheduler off (Turn on)', () => {
    const items = globalStatusItems({
      live: 'reconnecting',
      update: 'stuck',
      scheduler: { setting: 'off', locked_by: null },
      showScheduler: true,
    });
    expect(items.map((i) => [i.key, i.tone, i.short, i.action?.kind])).toEqual([
      ['reconnecting', 'blue', 'Reconnecting…', undefined],
      ['update', 'blue', 'Update', 'reload'],
      ['scheduler', 'yellow', 'Scheduler off', 'turn-on'],
    ]);
    expect(items[2]!.text).toBe('Scheduler is off — runs start only manually (Run now).');
  });

  it('a scheduler locked by the environment has no Turn on; global pages other than the Dashboard leave it out', () => {
    const locked = { setting: 'on' as const, locked_by: 'VIBEM_SCHEDULER_LOCK' };
    const [s] = globalStatusItems({ live: 'live', update: 'current', scheduler: locked, showScheduler: true });
    expect(s!.action).toBeUndefined();
    expect(s!.text).toContain('locked by the environment (VIBEM_SCHEDULER_LOCK)');
    expect(globalStatusItems({ live: 'live', update: 'current', scheduler: locked, showScheduler: false })).toEqual([]);
  });

  it('an update held by an edit says it reloads by itself', () => {
    const [u] = globalStatusItems({ live: 'live', update: 'held', scheduler: undefined, showScheduler: false });
    expect(u!.text).toContain('reloads by itself');
  });
});

describe('projectStatusItems', () => {
  it('an idle project says nothing', () => {
    expect(project({ entry: entry({}) })).toEqual([]);
  });

  it('runs that cannot start: simple mode in plain words with the page that fixes it, expert mode the raw reason (VM-3031)', () => {
    const reason = 'no node can take the run: pi: no usable claude account (no claude account for dev runs)';
    const blocked = (mode: 'simple' | 'expert') =>
      project({
        mode,
        entry: entry({ state: 'waiting', reason, cannot_start: { reason, since: '2026-12-12T00:00:00Z' } }),
      })[0]!;
    expect(blocked('simple').text).toMatch(/^Runs cannot start: No AI account can take Build runs yet\./);
    expect(blocked('simple').action).toMatchObject({ label: 'Open Accounts', to: '/integrations/ai' });
    expect(blocked('expert').text).toBe(`Runs cannot start: ${reason}`);
    expect(blocked('expert').action).toMatchObject({ label: 'Settings', to: '/projects/shop/settings' });
  });

  it('a node offline: one item per node with its runs and Open node', () => {
    const node = { id: 'N1', name: 'pi5-master', last_heartbeat: { at: '2026-12-12T00:53:00Z' } } as never;
    const items = project({
      down: [{ node }, { node }],
      liveRuns: 2,
      entry: entry({ state: 'running', reason: 'dev run' }),
    });
    expect(items[0]).toMatchObject({
      key: 'node-N1',
      tone: 'red',
      short: 'pi5-master offline',
      text: 'node pi5-master unreachable · last seen 7 min ago · 2 runs wait for it',
      action: { kind: 'link', to: '/nodes/N1', label: 'Open node' },
    });
    expect(items[1]).toMatchObject({
      key: 'running',
      short: '2 running',
      text: 'Running: dev run',
      detail: 'scheduler',
    });
    expect(items[1]!.action).toEqual({ kind: 'link', label: 'Runs', to: '/projects/shop/runs' });
  });

  it('draining, pause points, a blocker and missing secrets come with their full components', () => {
    const items = project({ draining: true, pausePoints: 2, blocker: 'no node has joined yet', held: 'Runs are held' });
    expect(items.map((i) => [i.key, i.short, i.detail])).toEqual([
      ['blocked', 'Nothing can start', 'blocker'],
      ['secrets', 'Needs secrets', 'secrets'],
      ['draining', 'Draining', 'draining'],
      ['pause', '2 pause points', 'pause-points'],
    ]);
  });

  it('waiting: shown, unless it only repeats the scheduler-off item; cannot_start links Settings', () => {
    const waiting = entry({ state: 'waiting', reason: 'scheduler is off' });
    expect(keys(project({ entry: waiting }))).toEqual(['waiting']);
    expect(keys(project({ entry: waiting, schedulerOff: true, schedulerReason: 'scheduler is off' }))).toEqual([]);
    const cannot = project({
      entry: entry({ state: 'waiting', reason: 'x', cannot_start: { reason: 'no account', since: '' } }),
    });
    expect(cannot.map((i) => [i.key, i.action])).toEqual([
      ['blocked', { kind: 'link', label: 'Settings', to: '/projects/shop/settings' }],
    ]);
  });
});

describe('sortStatus', () => {
  it('the same words twice (a project and its chat on one offline node) show once, the one with an action', () => {
    const node = { id: 'N1', name: 'pi5-master', last_heartbeat: null } as never;
    const chat: StatusItem = { key: 'chat-node', tone: 'red', short: 'pi5-master offline', text: 'chat', order: 3 };
    const items = [chat, ...project({ down: [{ node }] })];
    expect(sortStatus(items).map((i) => i.key)).toEqual(['node-N1']);
  });
});

describe('StatusStrip', () => {
  it('one line of dots and words in order, nothing when all is usual', () => {
    const items = [
      ...project({ liveRuns: 3 }),
      ...globalStatusItems({
        live: 'live',
        update: 'current',
        scheduler: { setting: 'off', locked_by: null },
        showScheduler: true,
      }),
    ];
    expect(stripText(items)).toBe('Scheduler off · 3 running');
    expect(keys(sortStatus(items))).toEqual(['scheduler', 'running']);
    const html = renderToString(
      <StaticRouter location="/projects/shop">
        <StatusStrip items={items} details={{}} onTurnOn={() => {}} onReload={() => {}} />
      </StaticRouter>,
    );
    expect(html).toContain('aria-label="Status: Scheduler off · 3 running"');
    expect(html).toContain('whitespace-nowrap');
    expect(html).not.toContain('Turn on'); // no buttons in the strip, only in the sheet
    expect(
      renderToString(
        <StaticRouter location="/">
          <StatusStrip items={[]} details={{}} onTurnOn={() => {}} onReload={() => {}} />
        </StaticRouter>,
      ),
    ).toBe('');
  });
});

describe('work cycle phase in the strip (VM-1787)', () => {
  it('direct mode: the running phase after the runs, its line in the sheet; idle and parallel mode add nothing', () => {
    const items = project({
      liveRuns: 1,
      phase: { phase: 'merge', head: 'Merge phase', reason: '1 merge run active, then the test phase' },
    });
    expect(keys(sortStatus(items))).toEqual(['running', 'phase']);
    expect(items.find((i) => i.key === 'phase')).toMatchObject({
      tone: 'gray',
      short: 'merge phase',
      text: 'Merge phase: 1 merge run active, then the test phase',
    });
    expect(keys(project({ phase: { phase: 'idle', head: 'Idle', reason: 'no work in any mode' } }))).toEqual([]);
    expect(keys(project({ phase: null }))).toEqual([]);
  });
});

describe('the browser offline (VM-2090)', () => {
  afterEach(() => vi.unstubAllGlobals());
  const item = () =>
    globalStatusItems({ live: 'reconnecting', update: 'current', scheduler: undefined, showScheduler: false })[0]!;
  it('says offline and that changes are not sent, instead of "reconnecting, nothing is lost"', () => {
    vi.stubGlobal('navigator', { onLine: false });
    expect(item()).toMatchObject({ short: 'Offline', tone: 'red' });
    expect(item().text).toContain('changes are not sent');
    vi.stubGlobal('navigator', { onLine: true });
    expect(item()).toMatchObject({ short: 'Reconnecting…', tone: 'blue' });
  });
});

describe('socket refused, master reachable (VM-2094)', () => {
  it('names the cause and that lists refresh, not "reconnecting" forever', () => {
    const [item] = globalStatusItems({
      live: 'degraded',
      update: 'current',
      scheduler: undefined,
      showScheduler: false,
    });
    expect(item).toMatchObject({ short: 'No live updates', tone: 'yellow' });
    expect(item!.text).toContain('the master is reachable but the events connection is refused');
    expect(item!.text).toContain('WebSocket support');
  });
});
