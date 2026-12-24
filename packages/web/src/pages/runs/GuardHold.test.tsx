// The banner of a run paused at a limit (VM-2829): what it names, both answers, refused, failed and no hold.
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { Run } from '@vibem/shared';
import { renderToString } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { GuardHoldBanner, GuardHoldView, newLimit, pendingHold } from './GuardHold.js';

const hold = {
  guard: 'tasks_created' as const,
  limit: 50,
  count: 51,
  max: 100,
  who: 'controller' as const,
  at: '2026-12-24T02:00:00.000Z',
  until: '2026-12-24T02:30:00.000Z',
};
const run = { id: '01JRUN00000000000000ABCDEF', status: 'running', stamps: { guard_hold: hold } } as unknown as Run;

const banner = (r: Run) =>
  renderToString(
    <QueryClientProvider client={new QueryClient()}>
      <GuardHoldBanner run={r} />
    </QueryClientProvider>,
  );
const view = (over: Partial<Parameters<typeof GuardHoldView>[0]> = {}) =>
  renderToString(
    <GuardHoldView hold={hold} refused={null} pending={false} error={null} onDecide={() => undefined} {...over} />,
  );

describe('GuardHoldBanner (VM-2829)', () => {
  it('names the limit, the current number and the highest allowed one, and offers both answers', () => {
    const html = banner(run);
    expect(html).toContain('Paused at a limit: Tasks created, 51 of 50.');
    expect(html).toContain('You can raise it to at most 500.');
    expect(html).toContain('Let it go on (up to 100)');
    expect(html).toContain('End it cleanly');
    expect(html).not.toContain('disabled=""');
  });

  it('is gone without a hold, on an ended run and on one that is being stopped', () => {
    expect(banner({ ...run, stamps: {} } as unknown as Run)).toBe('');
    expect(banner({ ...run, status: 'succeeded' })).toBe('');
    expect(
      pendingHold({ status: 'running', stamps: { guard_hold: hold, soft_stop: {} } } as unknown as Run),
    ).toBeNull();
  });

  it('says why it cannot be used, and why an answer failed', () => {
    const refused = view({ refused: 'Only the owner can do this.' });
    expect(refused).toContain('Only the owner can do this.');
    // The field and both buttons.
    expect(refused.match(/disabled=""/g)).toHaveLength(3);
    expect(view({ error: 'the run is stopping' })).toMatch(/role="alert"[^>]*>the run is stopping/);
  });

  it('takes a whole number above the limit, up to the highest allowed one', () => {
    expect(newLimit(' 51 ', hold, 500)).toBe(51);
    expect(newLimit('500', hold, 500)).toBe(500);
    for (const bad of ['50', '501', '', '60.5', '-60', 'x']) expect(newLimit(bad, hold, 500), bad).toBeNull();
  });
});
