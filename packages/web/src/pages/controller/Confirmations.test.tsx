// Confirmations of destructive controller calls in the chat (task 147).
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { Confirmation, InboxItem } from '@vibem/shared';
import { renderToString } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { Confirmations, openConfirmations, outcomeText } from './Confirmations.js';

const item = (over: Partial<InboxItem>): InboxItem =>
  ({
    id: 'I1',
    type: 'approval',
    gate: 'confirm',
    status: 'open',
    created_by: 'controller:P1',
    title: 'Confirm: Remove a repo from a project (shop / lib)',
    context: '`controller:P1` wants to: **Remove a repo from a project**.',
    ...over,
  }) as InboxItem;

describe('controller confirmations (task 147)', () => {
  it("lists only this controller's open confirm approvals", () => {
    const items = [
      item({}),
      item({ id: 'I2', created_by: 'controller:P2' }),
      item({ id: 'I3', gate: 'deploy' }),
      item({ id: 'I4', status: 'answered' }),
      item({ id: 'I5', type: 'question' }),
    ];
    expect(openConfirmations(items, 'controller:P1').map((i) => i.id)).toEqual(['I1']);
  });

  it('renders Approve / Reject for each open confirmation, nothing without any', () => {
    const render = (items: InboxItem[]) => {
      const c = new QueryClient();
      c.setQueryData(['inbox', 'confirmations', 'controller:P1'], items);
      return renderToString(
        <QueryClientProvider client={c}>
          <Confirmations actor="controller:P1" />
        </QueryClientProvider>,
      );
    };
    const html = render([item({})]);
    expect(html).toContain('Confirm: Remove a repo from a project (shop / lib)');
    expect(html).toContain('Approve');
    expect(html).toContain('Reject');
    expect(html).toContain('What it will do');
    expect(render([])).toBe('');
  });

  it('says what became of an approved call (task VM-1035)', () => {
    const c = (over: Partial<Confirmation>): Confirmation =>
      ({ id: 'I1', state: 'pending', result: null, reason: null, ...over }) as Confirmation;
    expect(outcomeText(undefined)).toBe('Approved — starting…');
    expect(outcomeText(c({ state: 'running' }))).toBe('Approved — running…');
    expect(outcomeText(c({ state: 'done', result: { status: 202, body: {}, job_id: 'J1' } }))).toBe(
      'Approved — executed (HTTP 202), job running…',
    );
    expect(
      outcomeText(
        c({ state: 'done', result: { status: 202, body: {}, job_id: 'J1', job_status: 'failed', exit_code: 3 } }),
      ),
    ).toBe('Approved — job failed, exit code 3');
    expect(outcomeText(c({ state: 'done', result: { status: 200, body: {} } }))).toBe('Approved — executed (HTTP 200)');
    expect(outcomeText(c({ state: 'failed', result: { status: 409, body: {} } }))).toBe(
      'Approved — the call failed (HTTP 409)',
    );
    expect(outcomeText(c({ state: 'expired', reason: 'the request expired 30 min after it was made' }))).toBe(
      'Not executed (expired): the request expired 30 min after it was made',
    );
  });
});
