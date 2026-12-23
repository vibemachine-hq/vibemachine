// Settings › Diagnostics › Master log (task VM-2821): every state renders, and the live follow comes back by itself.
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { MasterLogs, NodeLogLine } from '@vibem/shared';
import { renderToString } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { ApiError } from '../../lib/api.js';
import { atEnd, followsEnd } from '../LogCard.js';
import { followMaster, MASTER_LOG_ID, MasterLogCard, masterLogKey, mergeLines } from './MasterLogCard.js';

const line = (seq: number, over: Partial<NodeLogLine> = {}): NodeLogLine => ({
  seq,
  at: `2026-12-02T10:00:0${seq}.000Z`,
  level: 'info',
  text: `line ${seq}`,
  ...over,
});

function render(lines?: NodeLogLine[], error?: Error) {
  const c = new QueryClient();
  const query = c.getQueryCache().build<MasterLogs, Error>(c, { queryKey: masterLogKey('all') });
  if (lines) query.setData({ lines, keep: 1000 });
  if (error) query.setState({ status: 'error', error, errorUpdateCount: 1, fetchStatus: 'idle' });
  return renderToString(
    <QueryClientProvider client={c}>
      <MasterLogCard />
    </QueryClientProvider>,
  );
}

describe('MasterLogCard', () => {
  it('filled: the lines oldest first with their level, and the anchor of the failing checks', () => {
    const html = render([line(1), line(2, { level: 'error', text: 'disk full' })]);
    expect(html).toContain(`id="${MASTER_LOG_ID}"`);
    expect(html.indexOf('line 1')).toBeLessThan(html.indexOf('disk full'));
    expect(html).toContain('>error<');
    expect(html).not.toContain('stopped answering');
  });

  it('loading and empty', () => {
    expect(render()).toContain('Loading…');
    expect(render([])).toContain('No log lines since the master started.');
  });

  it('refused: says why and shows no controls or lines', () => {
    const html = render([line(1)], new ApiError(403, 'forbidden', 'not available to this token'));
    expect(html).toContain('You may not read the master');
    expect(html).toContain('Not available to this token.');
    expect(html).not.toContain('Download');
    expect(html).not.toContain('line 1');
  });

  it('a master that stopped answering keeps the lines and says since when', () => {
    const html = render([line(1)], new ApiError(0, 'network', 'fetch failed'));
    expect(html).toMatch(/The master stopped answering: the log stops at \d\d:\d\d:\d\d\./);
    expect(html).toContain('line 1');
  });

  it('an error before the first answer', () => {
    const html = render(undefined, new ApiError(500, 'internal', 'boom'));
    expect(html).toContain('log could not be read. Trying again every 5 seconds.');
    expect(html).not.toContain('Loading…');
  });
});

describe('the live follow', () => {
  it('a reconnect does not repeat the lines already shown', () => {
    expect(mergeLines([line(1), line(2)], [line(2), line(3)]).map((l) => l.seq)).toEqual([1, 2, 3]);
    // A restarted master counts from 1 again: other times, other lines.
    expect(mergeLines([line(1)], [line(1, { at: '2026-12-02T11:00:00.000Z' })])).toHaveLength(2);
  });

  it('opens again after an end and a failure, and gives up when refused', async () => {
    const said: string[] = [];
    const answers = [
      () => Promise.resolve(),
      () => Promise.reject(new TypeError('fetch failed')),
      () => Promise.reject(new ApiError(403, 'forbidden', 'no')),
    ];
    await followMaster({
      follow: ({ onOpen }) => {
        onOpen();
        return answers.shift()!();
      },
      signal: new AbortController().signal,
      onOpen: () => said.push('open'),
      onLines: () => {},
      onStop: () => said.push('stop'),
      onRefused: () => said.push('refused'),
      pause: () => Promise.resolve(),
    });
    expect(said).toEqual(['open', 'stop', 'open', 'stop', 'open', 'refused']);
  });

  it('keeps the place of a reader who scrolled up', () => {
    expect(atEnd({ scrollHeight: 1000, clientHeight: 400, scrollTop: 600 })).toBe(true);
    expect(atEnd({ scrollHeight: 1000, clientHeight: 400, scrollTop: 300 })).toBe(false);
  });

  it('lines that grow under the box do not end the following, scrolling up does', () => {
    const box = (scrollTop: number, scrollHeight = 1200) => ({ scrollHeight, clientHeight: 400, scrollTop });
    expect(followsEnd({ follow: true, top: 600 }, box(600))).toBe(true);
    expect(followsEnd({ follow: true, top: 600 }, box(590))).toBe(false);
    expect(followsEnd({ follow: false, top: 300 }, box(400))).toBe(false);
    expect(followsEnd({ follow: false, top: 300 }, box(800))).toBe(true);
  });
});
