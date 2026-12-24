import { QueryClient, QueryObserver } from '@tanstack/react-query';
import { describe, expect, it, vi } from 'vitest';
import {
  change,
  changeLabel,
  customDays,
  dayKey,
  historyQuery,
  movingWindow,
  parseDay,
  periodOf,
  previousLabel,
  previousOf,
  windowQuery,
  type UsageWindow,
} from './period.js';

const local = (y: number, m: number, d: number, h = 0, min = 0) => new Date(y, m - 1, d, h, min).getTime();
const NOW = local(2026, 12, 7, 14, 30) + 25_000;
const p = (q: string) => periodOf(new URLSearchParams(q), NOW);

describe('Usage periods (VM-1012)', () => {
  it('presets run back from now, 7 days by default', () => {
    const week = p('');
    expect(week).toMatchObject({ key: '7d', until: null, by: 'day', label: '7 days', ms: 7 * 86_400_000 });
    expect(Date.parse(week.since)).toBe(local(2026, 11, 30, 14, 30));
    expect(p('range=24h')).toMatchObject({ key: '24h', by: 'hour', ms: 86_400_000 });
    expect(p('range=bogus').key).toBe('7d');
  });

  it('today starts at local midnight; its previous period is the same hours yesterday', () => {
    const t = p('range=today');
    expect(Date.parse(t.since)).toBe(local(2026, 12, 7));
    expect(t).toMatchObject({ until: null, by: 'hour', from: '2026-12-07', to: '2026-12-07' });
    expect(t.ms).toBe(14.5 * 3_600_000);
    const prev = previousOf(t);
    expect(Date.parse(prev.since)).toBe(local(2026, 12, 6, 9, 30));
    expect(prev.until).toBe(t.since);
    expect(previousLabel(t)).toBe('the same hours yesterday');
  });

  it('custom days: to is included, days in hours, longer in days', () => {
    const c = p('range=custom&from=2026-11-01&to=2026-11-20');
    expect(Date.parse(c.since)).toBe(local(2026, 11, 1));
    expect(Date.parse(c.until!)).toBe(local(2026, 11, 21));
    expect(c).toMatchObject({ by: 'day', label: '1 Nov – 20 Nov', from: '2026-11-01', to: '2026-11-20' });
    expect(previousLabel(c)).toBe('the previous 20 days');
    const prev = previousOf(c);
    expect(Date.parse(prev.since)).toBe(Date.parse(c.since) - c.ms);
    expect(prev.until).toBe(c.since);
    const one = p('range=custom&from=2026-12-01&to=2026-12-01');
    expect(one).toMatchObject({ by: 'hour', label: '1 Dec' });
    // Early in a custom day the period is an hour or two: singular for one (VM-1242).
    expect(previousLabel({ key: 'custom', ms: 3_600_000 })).toBe('the previous hour');
    expect(previousLabel({ key: 'custom', ms: 20 * 60_000 })).toBe('the previous hour');
    expect(previousLabel({ key: 'custom', ms: 2 * 3_600_000 })).toBe('the previous 2 hours');
    // Today as the last day ends now.
    expect(Date.parse(p('range=custom&from=2026-12-06&to=2026-12-07').until!)).toBe(local(2026, 12, 7, 14, 30));
    expect(p('range=custom&from=2025-12-01&to=2025-12-03').label).toBe('1 Dec 2025 – 3 Dec 2025');
  });

  it('custom days are made sane', () => {
    const today = local(2026, 12, 7);
    expect(customDays(null, null, NOW)).toEqual({ from: local(2026, 12, 1), to: today });
    expect(customDays('2026-11-20', '2026-11-01', NOW)).toEqual({ from: local(2026, 11, 1), to: local(2026, 11, 20) });
    expect(customDays('2026-12-01', '2027-03-01', NOW).to).toBe(today);
    expect(customDays('2020-01-01', '2026-12-07', NOW).from).toBe(local(2025, 12, 7));
    expect(parseDay('2026-02-30')).toBeNaN();
    expect(dayKey(local(2026, 3, 4))).toBe('2026-03-04');
  });

  it('changes', () => {
    expect(change(0, 0)).toBeNull();
    expect(change(5, 0)).toBe(Infinity);
    expect(changeLabel(110, 100)).toBe('+10%');
    expect(changeLabel(50, 100)).toBe('−50%');
    expect(changeLabel(100.2, 100)).toBe('±0%');
    expect(changeLabel(3, 0)).toBe('new');
    expect(changeLabel(0, 0)).toBeNull();
    expect(changeLabel(2500, 100)).toBe('+2.4k%');
  });

  it('queries', () => {
    expect(windowQuery({ since: 'a', until: null })).toEqual({ since: 'a' });
    expect(windowQuery({ since: 'a', until: 'b' })).toEqual({ since: 'a', until: 'b' });
    expect(historyQuery(p('range=30d'))).toEqual({ range: '30d' });
    expect(historyQuery(p('range=today'))).toEqual({ since: p('range=today').since });
  });
});

describe('movingWindow (VM-2701)', () => {
  const at = (q: string, minutes = 0) => periodOf(new URLSearchParams(q), NOW + minutes * 60_000);
  type Asked = [win: UsageWindow, project?: string];
  const options = (
    client: QueryClient,
    [win, project]: Asked,
    queryFn: () => Promise<string> = () => new Promise(() => {}),
  ) => ({
    queryKey: ['x', win.since, win.until, project ?? null],
    queryFn,
    retry: false,
    ...movingWindow<string>(client, win, project ?? null),
  });
  /** What the screen shows right after it goes from one query to another whose answer is still to come. */
  const shown = (from: Asked, to: Asked) => {
    const client = new QueryClient();
    const first = options(client, from);
    const observer = new QueryObserver<string>(client, first);
    const stop = observer.subscribe(() => {});
    client.setQueryData(first.queryKey, 'numbers');
    observer.setOptions(options(client, to));
    const { data, isFetching } = observer.getCurrentResult();
    stop();
    client.clear();
    expect(isFetching).toBe(true);
    return data;
  };

  it.each(['range=today', 'range=24h', 'range=7d', 'range=30d'])('%s keeps its numbers a minute later', (q) => {
    // Today's own start stays; the period before it moves with the clock like the others.
    expect(previousOf(at(q)).since).not.toBe(previousOf(at(q, 1)).since);
    expect(shown([at(q)], [at(q, 1)])).toBe('numbers');
    expect(shown([previousOf(at(q))], [previousOf(at(q, 1))])).toBe('numbers');
  });

  it('another period, other custom days, the period before or another project start empty', () => {
    const week: Asked = [at('range=7d')];
    expect(shown(week, [at('range=30d')])).toBeUndefined();
    expect(shown(week, [previousOf(at('range=7d'))])).toBeUndefined();
    expect(shown(week, [at('range=7d', 1), 'shop'])).toBeUndefined();
    const custom = (from: string): Asked => [at(`range=custom&from=${from}&to=2026-12-05`)];
    expect(shown(custom('2026-12-01'), custom('2026-12-02'))).toBeUndefined();
    expect(shown([{ since: 'a', until: null }], [{ since: 'b', until: null }])).toBeUndefined();
  });

  it('the numbers stay when the moved windows cannot be read, and are replaced once one can (VM-2910)', async () => {
    const client = new QueryClient();
    const observer = new QueryObserver<string>(
      client,
      options(client, [at('range=7d')], async () => 'numbers'),
    );
    const stop = observer.subscribe(() => {});
    await vi.waitFor(() => expect(observer.getCurrentResult().data).toBe('numbers'));
    for (const minute of [1, 2]) {
      observer.setOptions(options(client, [at('range=7d', minute)], () => Promise.reject(new Error('away'))));
      await vi.waitFor(() => expect(observer.getCurrentResult().isError).toBe(true));
      expect(observer.getCurrentResult().data).toBe('numbers');
    }
    observer.setOptions(options(client, [at('range=7d', 3)], async () => 'new numbers'));
    await vi.waitFor(() => expect(observer.getCurrentResult().data).toBe('new numbers'));
    expect(observer.getCurrentResult().error).toBeNull();
    stop();
    client.clear();
  });
});
