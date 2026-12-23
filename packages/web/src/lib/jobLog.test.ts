import type { JobLogLine } from '@vibem/shared';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { api } from './api.js';
import { JOB_LOG_PAGE, readJobLog } from './jobLog.js';

/** A fake `listJobLogs` over a growing log: oldest first, `filter[seq][gt]`, `next_cursor` while more lines wait. */
function fakeLog(log: JobLogLine[]) {
  return vi.spyOn(api.ops, 'listJobLogs').mockImplementation((async (args: {
    query: { limit: number; filter?: { seq: { gt: string } } };
  }) => {
    const rest = log.filter((l) => l.seq > Number(args.query.filter?.seq.gt ?? 0));
    const items = rest.slice(0, args.query.limit);
    return { items, next_cursor: rest.length > items.length ? 'more' : null };
  }) as never);
}
const line = (seq: number, text = `step ${seq}`): JobLogLine => ({
  seq,
  at: '2026-12-23T10:00:00.000Z',
  attempt: 1,
  line: text,
});
const steps = (n: number) => Array.from({ length: n }, (_, i) => line(i + 1));

describe('readJobLog (VM-2536)', () => {
  afterEach(() => vi.restoreAllMocks());

  it('reads a log longer than one page to its last line', async () => {
    const log = [...steps(800), line(801, 'ERROR: no space left on device')];
    const spy = fakeLog(log);
    expect(await readJobLog('J1')).toEqual(log);
    expect(spy).toHaveBeenCalledTimes(2);
  });

  it('a poll of a running job reads only the new lines', async () => {
    const log = steps(JOB_LOG_PAGE);
    const spy = fakeLog(log);
    const known = await readJobLog('J1');
    log.push(line(900));
    expect((await readJobLog('J1', known)).at(-1)?.seq).toBe(900);
    expect(spy.mock.calls.at(-1)?.[0]).toMatchObject({ query: { filter: { seq: { gt: String(JOB_LOG_PAGE) } } } });
    expect(await readJobLog('J1', log)).toHaveLength(JOB_LOG_PAGE + 1);
    expect(known).toHaveLength(JOB_LOG_PAGE);
  });

  it('ends when an answer brings no newer line', async () => {
    vi.spyOn(api.ops, 'listJobLogs').mockResolvedValue({ items: [line(1)], next_cursor: 'same' } as never);
    expect(await readJobLog('J1')).toHaveLength(1);
  });
});
