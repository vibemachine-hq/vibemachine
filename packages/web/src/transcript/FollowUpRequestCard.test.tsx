import type { ChatRequest } from '@vibem/shared';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { ReactNode } from 'react';
import { renderToString } from 'react-dom/server';
import { MemoryRouter } from 'react-router';
import { describe, expect, it } from 'vitest';
import { ChatRequestCard } from './ChatRequestCard.js';
import { chatRequestsKey, isChatRequestsKey } from './chatRequestParts.js';
import { followUpWhenLabel, FollowUpStrip } from './FollowUpRequestCard.js';
import { fullTime } from '../ui/format.js';

const req = (over: Partial<ChatRequest> = {}): ChatRequest => ({
  id: '01M97Z0000000000000000000A',
  project_id: '01M97Z0000000000000000000P',
  run_id: '01M97Z0000000000000000000R',
  kind: 'follow_up',
  spec: {
    when: { on: 'task_merged', task: 'VM-806', task_id: '01M97Z0000000000000000000T' },
    instruction: 'Verify the **push** on main and tell the owner.',
  },
  state: 'pending',
  answer: null,
  summary: null,
  resolved_by: null,
  delivered_to: null,
  created_by: 'controller:01M97Z0000000000000000000P',
  created_at: '2026-12-07T01:00:00.000Z',
  resolved_at: null,
  expires_at: '2026-12-14T01:00:00.000Z',
  ...over,
});

function render(node: ReactNode) {
  return renderToString(
    <MemoryRouter>
      <QueryClientProvider client={new QueryClient()}>{node}</QueryClientProvider>
    </MemoryRouter>,
  );
}

const text = (html: string) => html.replace(/<[^>]+>/g, '').replace(/&quot;/g, '"');

describe('follow-up card (VM-1002)', () => {
  it('waiting: the condition, the instruction and Cancel', () => {
    const html = render(<ChatRequestCard request={req()} />);
    expect(html).toContain('data-kind="follow_up"');
    expect(html).toContain('data-state="pending"');
    const t = text(html);
    expect(t).toContain('Follow-up: VM-806 merged');
    expect(t).toContain('When: VM-806 merged');
    expect(t).toContain('waiting');
    expect(html).toMatch(/<strong[^>]*>push<\/strong>/);
    expect(t).toMatch(/stops waiting 14 Dec 2026, \d\d:00/);
    expect(t).toContain('Cancel follow-up');
  });

  it('fired: what happened and the result once the session reported it; no Cancel', () => {
    const fired = req({
      state: 'answered',
      title: undefined,
      answer: { fired_at: '2026-12-07T02:00:00.000Z', met: true, note: 'VM-806 is merged: run 01M… into main' },
      summary: 'fired: VM-806 is merged',
      resolved_by: 'system',
      resolved_at: '2026-12-07T02:00:00.000Z',
    } as Partial<ChatRequest>);
    let t = text(render(<ChatRequestCard request={fired} />));
    expect(t).toContain('fired');
    expect(t).toContain('VM-806 is merged: run 01M… into main');
    expect(t).toContain('Result:not reported yet');
    expect(t).not.toContain('Cancel');
    const reported = req({
      ...fired,
      answer: {
        ...(fired.answer as object),
        results: [{ item: 'result', status: 'applied', note: 'verified on main' }],
      },
    });
    t = text(render(<ChatRequestCard request={reported} />));
    expect(t).toContain('Result:doneverified on main');

    const cannot = req({
      ...fired,
      answer: { fired_at: '2026-12-07T02:00:00.000Z', met: false, note: 'VM-806 was cancelled' },
    });
    expect(text(render(<ChatRequestCard request={cannot} />))).toContain('cannot happen');
  });

  it('cancelled or expired: one line', () => {
    const t = text(render(<ChatRequestCard request={req({ state: 'expired', summary: 'expired unanswered' })} />));
    expect(t).toContain('Follow-up: VM-806 merged — expired: expired unanswered');
  });

  it("the strip lists the chat's waiting follow-ups with Cancel, including an earlier session's", () => {
    expect(render(<FollowUpStrip requests={[req({ state: 'answered' })]} />)).toBe('');
    const earlier = req({
      id: '01M97Z0000000000000000000B',
      run_id: '01M97Z0000000000000000000S',
      spec: { when: { on: 'time', at: '2026-12-07T09:00:00.000Z' }, instruction: 'Look at the queue.' },
    });
    const html = render(<FollowUpStrip requests={[req(), earlier, req({ kind: 'text', spec: { title: 'x' } })]} />);
    const t = text(html);
    expect(t).toContain('2 follow-ups waiting');
    expect(t).toContain('VM-806 merged — Verify the **push** on main and tell the owner.');
    // The page's date format in the viewer's zone (VM-1261), not `2026-12-07 09:00 UTC`.
    expect(t).toContain(`at ${fullTime('2026-12-07T09:00:00.000Z')} — Look at the queue.`);
    expect(t).not.toContain('UTC');
    expect(t.match(/Cancel/g)).toHaveLength(2);
  });

  it("cancelling an earlier session's follow-up refreshes the viewed chat's list too (VM-1116)", async () => {
    const qc = new QueryClient();
    qc.setQueryData(chatRequestsKey('viewed'), []);
    qc.setQueryData(chatRequestsKey('earlier'), []);
    qc.setQueryData(['runs', 'viewed'], {});
    await qc.invalidateQueries({ predicate: (q) => isChatRequestsKey(q.queryKey) });
    expect(qc.getQueryState(chatRequestsKey('viewed'))?.isInvalidated).toBe(true);
    expect(qc.getQueryState(chatRequestsKey('earlier'))?.isInvalidated).toBe(true);
    expect(qc.getQueryState(['runs', 'viewed'])?.isInvalidated).toBe(false);
  });
});

describe('follow-up times in the page format and cron in words (VM-1261)', () => {
  const next = '2026-12-14T07:00:00.000Z';
  it('a time reads like "stops waiting"; a cron like Automations › Schedules with its next time', () => {
    expect(followUpWhenLabel({ on: 'time', at: next })).toBe(`at ${fullTime(next)}`);
    expect(followUpWhenLabel({ on: 'cron', cron: '0 9 * * 1', tz: 'Europe/Kyiv', at: next })).toBe(
      `every Monday at 09:00 (Europe/Kyiv), next ${fullTime(next)}`,
    );
    // An expression without words keeps the expression.
    expect(followUpWhenLabel({ on: 'cron', cron: '0 0 1,15 * *' })).toBe('cron 0 0 1,15 * *');
    expect(followUpWhenLabel({ on: 'task_merged', task: 'VM-806', task_id: 'x' })).toBe('VM-806 merged');
  });

  it('the card shows the label, never the raw cron or UTC', () => {
    const cron = req({
      spec: { when: { on: 'cron', cron: '0 9 * * 1', tz: 'Europe/Kyiv', at: next }, instruction: 'Weekly.' },
    });
    const t = text(render(<ChatRequestCard request={cron} />));
    expect(t).toContain('every Monday at 09:00 (Europe/Kyiv)');
    expect(t).not.toContain('0 9 * * 1');
    expect(t).not.toContain('UTC');
  });
});
