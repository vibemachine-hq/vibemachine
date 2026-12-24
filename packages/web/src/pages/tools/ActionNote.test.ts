// What became of an action on the Tools pages (VM-2697): the queued jobs are followed to their end.
import { describe, expect, it } from 'vitest';
import { jobsLine, toolChangeText } from './ActionNote.js';

const job = (
  id: string,
  status: 'queued' | 'running' | 'succeeded' | 'failed' | 'cancelled',
  error = null as never,
) => ({
  id,
  status,
  error,
});

describe('jobsLine', () => {
  it('one job: queued, running, done, or why not', () => {
    expect(jobsLine('Sync', [undefined])).toEqual({ text: 'Sync queued.', failed: false, open: null });
    expect(jobsLine('Sync', [job('a', 'running')])).toEqual({ text: 'Sync running…', failed: false, open: 'a' });
    expect(jobsLine('Sync', [job('a', 'succeeded')]).text).toBe('Sync done.');
    expect(jobsLine('Sync', [job('a', 'failed', 'disk full' as never)])).toEqual({
      text: 'Sync failed: disk full',
      failed: true,
      open: 'a',
    });
    expect(jobsLine('Sync', [job('a', 'cancelled')])).toMatchObject({ text: 'Sync cancelled.', failed: false });
  });

  it('several: how many nodes are done, the link opens the failed one', () => {
    expect(jobsLine('Sync', [job('a', 'succeeded'), job('b', 'running')]).text).toBe('Sync: 1 of 2 nodes done…');
    expect(jobsLine('Sync', [job('a', 'succeeded'), job('b', 'failed')])).toEqual({
      text: 'Sync: 1 of 2 nodes done, 1 failed.',
      failed: true,
      open: 'b',
    });
    expect(jobsLine('Sync', []).text).toBe('Sync: no connected node with Nix.');
  });
});

it('an update says the version it ended on', () => {
  const c = { name: 'claude', node_name: 'pi5', current: '2.1.0' };
  expect(toolChangeText({ ...c, action: 'installed' })).toBe('claude on pi5 is now 2.1.0.');
  expect(toolChangeText({ ...c, action: 'unchanged' })).toBe('claude 2.1.0 is already current on pi5.');
});
