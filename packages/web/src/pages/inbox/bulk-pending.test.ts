// Held bulk actions (task VM-1055): a confirmed action waits 10 s before POST /inbox/bulk; Undo sends nothing, one
// card can leave the batch, a hidden page sends keepalive requests, unmount a plain one, a failed send offers Retry.
import type { InboxBulkResult, InboxItem } from '@vibem/shared';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { INBOX_BULK_MAX } from '@vibem/shared';
import {
  BULK_UNDO_MS,
  BulkHolder,
  bulkChunks,
  bulkItemLabel,
  BulkPartialError,
  retryRequest,
  sendAllAtOnce,
  sendInChunks,
  type BulkRequest,
  type HeldBulk,
} from './bulk-pending.js';

const result = (b: BulkRequest): InboxBulkResult => ({
  action: b.action,
  dry_run: false,
  applied: b.ids.length,
  skipped: 0,
  failed: 0,
  results: b.ids.map((id) => ({ id, outcome: 'applied' })) as InboxBulkResult['results'],
});

let sent: BulkRequest[];
let leaving: BulkRequest[];
let states: (HeldBulk['state'] | null)[];
let results: InboxBulkResult[];
let fail: boolean;

beforeEach(() => {
  vi.useFakeTimers();
  sent = [];
  leaving = [];
  states = [];
  results = [];
  fail = false;
});
afterEach(() => vi.useRealTimers());

const holder = () =>
  new BulkHolder({
    send: async (b) => {
      sent.push({ action: b.action, ids: [...b.ids], ...(b.reason ? { reason: b.reason } : {}) });
      if (fail) throw new Error('master unreachable');
      return result(b);
    },
    sendLeaving: async (b) => {
      leaving.push(b);
      if (fail) throw new Error('master unreachable');
      return result(b);
    },
    onChange: (b) => states.push(b?.state ?? null),
    onResult: (r) => results.push(r),
  });
const labels = { A: { verb: 'Answered', label: 'A · Postgres' }, B: { verb: 'Answered', label: 'B · SQLite' } };
const batch = { action: 'accept_recommended' as const, ids: ['A', 'B', 'C'], labels };

describe('BulkHolder (VM-1055)', () => {
  it('holds for 10 s, then sends once and reports the result', async () => {
    const h = holder();
    h.hold(batch);
    expect(h.held).toMatchObject({ state: 'waiting', ids: ['A', 'B', 'C'] });
    await vi.advanceTimersByTimeAsync(BULK_UNDO_MS - 1);
    expect(sent).toEqual([]);
    await vi.advanceTimersByTimeAsync(1);
    expect(sent).toEqual([{ action: 'accept_recommended', ids: ['A', 'B', 'C'] }]);
    expect(h.held).toBeNull();
    expect(results).toHaveLength(1);
    expect(states).toEqual(['waiting', 'sending', null]);
  });

  it('Undo within the window sends nothing', async () => {
    const h = holder();
    h.hold(batch);
    await vi.advanceTimersByTimeAsync(9_000);
    h.undo();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(sent).toEqual([]);
    expect(h.held).toBeNull();
  });

  it("one card's Undo takes it out; the last applied card out drops the batch", async () => {
    const h = holder();
    h.hold(batch);
    h.undoItem('A');
    expect(Object.keys(h.held!.labels)).toEqual(['B']);
    await vi.advanceTimersByTimeAsync(BULK_UNDO_MS);
    expect(sent).toEqual([{ action: 'accept_recommended', ids: ['B', 'C'] }]);
    h.hold(batch);
    h.undoItem('A');
    h.undoItem('B');
    expect(h.held).toBeNull();
    await vi.advanceTimersByTimeAsync(BULK_UNDO_MS);
    expect(sent).toHaveLength(1);
  });

  it('a new batch sends the waiting one at once', async () => {
    const h = holder();
    h.hold({ ...batch, action: 'resolve', reason: 'not needed any more' });
    h.hold(batch);
    await vi.advanceTimersByTimeAsync(0);
    expect(sent).toEqual([{ action: 'resolve', ids: ['A', 'B', 'C'], reason: 'not needed any more' }]);
    expect(h.held).toMatchObject({ action: 'accept_recommended', state: 'waiting' });
    await vi.advanceTimersByTimeAsync(BULK_UNDO_MS);
    expect(sent).toHaveLength(2);
  });

  it('a hidden page sends a keepalive request; unmount a plain one; nothing twice', async () => {
    const h = holder();
    h.hold(batch);
    // Hidden, before-unload, then page hide (VM-1055): one request.
    h.leave();
    h.leave();
    expect(leaving).toHaveLength(1);
    expect(h.held).toMatchObject({ state: 'sending' });
    h.undo();
    h.unmount();
    await vi.advanceTimersByTimeAsync(BULK_UNDO_MS);
    expect(sent).toEqual([]);
    const other = holder();
    other.hold(batch);
    other.unmount();
    await vi.advanceTimersByTimeAsync(BULK_UNDO_MS);
    expect(sent).toEqual([{ action: 'accept_recommended', ids: ['A', 'B', 'C'] }]);
  });

  it('a page that comes back shows how the send of the hidden page ended (VM-2706)', async () => {
    const h = holder();
    h.hold(batch);
    h.leave();
    await vi.advanceTimersByTimeAsync(0);
    expect(h.held).toBeNull();
    expect(results).toHaveLength(1);
    fail = true;
    h.hold(batch);
    h.leave();
    await vi.advanceTimersByTimeAsync(0);
    expect(h.held).toMatchObject({ state: 'failed', error: 'Master unreachable.' });
    fail = false;
    h.retry();
    await vi.advanceTimersByTimeAsync(0);
    expect(sent).toHaveLength(1);
    expect(h.held).toBeNull();
  });

  it('a failed send stays as failed with Retry; Dismiss drops it', async () => {
    fail = true;
    const h = holder();
    h.hold(batch);
    await vi.advanceTimersByTimeAsync(BULK_UNDO_MS);
    await vi.advanceTimersByTimeAsync(0);
    expect(h.held).toMatchObject({ state: 'failed', error: 'Master unreachable.' });
    fail = false;
    h.retry();
    await vi.advanceTimersByTimeAsync(0);
    expect(sent).toHaveLength(2);
    expect(h.held).toBeNull();
    fail = true;
    h.hold(batch);
    await vi.advanceTimersByTimeAsync(BULK_UNDO_MS);
    h.dismiss();
    expect(h.held).toBeNull();
  });
});

describe('bulkItemLabel (VM-1055)', () => {
  const item = (over: Partial<InboxItem>) =>
    ({
      id: 'X',
      type: 'question',
      status: 'open',
      options: [
        { key: 'a', label: 'Postgres' },
        { key: 'b', label: 'SQLite' },
      ],
      default_option: 'b',
      gate: null,
      ...over,
    }) as InboxItem;
  it('the option the action picks, else what the action does', () => {
    expect(bulkItemLabel(item({}), 'accept_recommended')).toEqual({ verb: 'Answered', label: 'B · SQLite' });
    expect(bulkItemLabel(item({}), 'resolve')).toEqual({ verb: 'Resolved', label: '' });
    expect(bulkItemLabel(item({}), 'discuss')).toEqual({ verb: 'Sent to the controller', label: '' });
    expect(bulkItemLabel(item({ type: 'health', options: [] }), 'acknowledge')).toEqual({
      verb: 'Acknowledged',
      label: '',
    });
  });
});

describe('bulk actions above INBOX_BULK_MAX items (VM-2068)', () => {
  const ids = (n: number) => Array.from({ length: n }, (_, i) => `I${String(i).padStart(3, '0')}`);

  it('splits the ids into calls of at most INBOX_BULK_MAX and merges the results', async () => {
    expect(bulkChunks(ids(450)).map((c) => c.length)).toEqual([INBOX_BULK_MAX, INBOX_BULK_MAX, 50]);
    expect(bulkChunks([])).toEqual([]);
    const calls: BulkRequest[] = [];
    const r = await sendInChunks({ action: 'resolve', ids: ids(224), reason: 'duplicates of VM-1' }, async (b) => {
      calls.push(b);
      return { ...result(b), skipped: 1, applied: b.ids.length - 1, run_ids: ['R1'] };
    });
    expect(calls.map((c) => [c.ids.length, c.reason])).toEqual([
      [200, 'duplicates of VM-1'],
      [24, 'duplicates of VM-1'],
    ]);
    expect(r).toMatchObject({ action: 'resolve', applied: 222, skipped: 2, failed: 0, run_ids: ['R1'] });
    expect(r.results).toHaveLength(224);
  });

  it('a failure after a piece went through names what was sent; the first piece failing throws as is', async () => {
    let n = 0;
    const second = sendInChunks({ action: 'acknowledge', ids: ids(250) }, async (b) => {
      if (n++ === 1) throw new Error('master unreachable');
      return result(b);
    });
    await expect(second).rejects.toBeInstanceOf(BulkPartialError);
    await expect(second).rejects.toMatchObject({ done: ids(200) });
    const first = sendInChunks({ action: 'acknowledge', ids: ids(250) }, async () => {
      throw new Error('master unreachable');
    });
    await expect(first).rejects.not.toBeInstanceOf(BulkPartialError);
  });

  it('a page that goes away starts every piece at once and names what went through (VM-2706)', async () => {
    const calls: number[] = [];
    const all = sendAllAtOnce({ action: 'resolve', ids: ids(450) }, async (b) => {
      calls.push(b.ids.length);
      if (b.ids[0] === 'I200') throw new Error('master unreachable');
      return result(b);
    });
    expect(calls).toEqual([200, 200, 50]);
    await expect(all).rejects.toMatchObject({ done: [...ids(450).slice(0, 200), ...ids(450).slice(400)] });
    await expect(sendAllAtOnce({ action: 'resolve', ids: ids(250) }, async (b) => result(b))).resolves.toMatchObject({
      applied: 250,
    });
  });

  it('a held batch failing half-way keeps only the unsent items for Retry', async () => {
    const all = ids(224);
    const calls: string[][] = [];
    let failSecond = true;
    const h = new BulkHolder({
      send: (b) =>
        sendInChunks(b, async (piece) => {
          calls.push([...piece.ids]);
          if (calls.length === 2 && failSecond) throw new Error('master unreachable');
          return result(piece);
        }),
      onChange: (b) => states.push(b?.state ?? null),
      onResult: (r) => results.push(r),
    });
    const labels = Object.fromEntries(all.map((id) => [id, { verb: 'Resolved', label: '' }]));
    h.hold({ action: 'resolve', ids: all, reason: 'not needed any more', labels });
    await vi.advanceTimersByTimeAsync(BULK_UNDO_MS);
    await vi.advanceTimersByTimeAsync(0);
    expect(h.held).toMatchObject({ state: 'failed', ids: all.slice(200) });
    expect(Object.keys(h.held!.labels)).toEqual(all.slice(200));
    failSecond = false;
    h.retry();
    await vi.advanceTimersByTimeAsync(0);
    expect(calls.map((c) => c.length)).toEqual([200, 24, 24]);
    expect(h.held).toBeNull();
    expect(results.at(-1)).toMatchObject({ applied: 24 });
  });
});

describe('Retry of the items a bulk action failed on (VM-2657)', () => {
  it('sends the failed ones with the action and reason they went out with, also the second time', async () => {
    const partly = async (b: BulkRequest): Promise<InboxBulkResult> => ({
      ...result(b),
      applied: b.ids.length - 1,
      failed: 1,
      results: b.ids.map((id) => ({ id, outcome: id === 'B' ? 'failed' : 'applied' })) as InboxBulkResult['results'],
    });
    const first = { action: 'resolve' as const, ids: ['A', 'B'], reason: 'not needed any more' };
    const again = { ...first, ids: ['B'] };
    expect(retryRequest(await sendInChunks(first, partly))).toEqual(again);
    expect(retryRequest(await sendInChunks(again, partly))).toEqual(again);
    expect(retryRequest(await sendAllAtOnce(first, partly))).toEqual(again);
    expect(retryRequest(await sendInChunks({ action: 'acknowledge', ids: ['B'] }, partly))).toEqual({
      action: 'acknowledge',
      ids: ['B'],
    });
  });
});
