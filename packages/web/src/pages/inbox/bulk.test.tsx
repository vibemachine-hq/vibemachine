import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { InboxBulkAction, InboxItem, InboxType } from '@vibem/shared';
import { renderToString } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { actionCounts, checkState, resultText, selectChoices, selectionText } from './bulk.js';
import { ApiError } from '../../lib/api.js';
import { BulkConfirmDialog, BulkResultLine } from './BulkBar.js';
import { BulkPartialError, retryRequest, withoutSent, type BulkOutcome } from './bulk-pending.js';

const OK = [
  { key: 'ok', label: 'OK' },
  { key: 'change', label: 'Change' },
];
const YES_NO = [
  { key: 'a', label: 'Postgres' },
  { key: 'b', label: 'SQLite' },
];
let n = 0;
const item = (over: Partial<InboxItem>): InboxItem => ({
  id: `01JITEM00000000000000000${String(++n).padStart(2, '0')}`,
  version: 1,
  project_id: null,
  type: 'question',
  title: 'Which DB?',
  context: '',
  options: YES_NO,
  default_option: null,
  urgency: 'normal',
  blocking: false,
  task_ids: [],
  run_id: null,
  gate: null,
  status: 'open',
  auto_resolve_after: null,
  auto_resolve_at: null,
  answer: null,
  thread: [],
  created_by: 'owner',
  created_at: '2026-12-06T12:00:00.000Z',
  ...over,
});
const label = (t: InboxType) => ({ assumption: 'Agent decisions', question: 'Questions' })[t as 'question'] ?? t;

const assumption = () => item({ type: 'assumption', options: OK, default_option: 'ok', title: 'Used WAL' });
const approval = () =>
  item({
    type: 'approval',
    gate: 'deploy',
    options: [
      { key: 'approve', label: 'Approve' },
      { key: 'reject', label: 'Reject' },
    ],
  });
const check = () => item({ type: 'owner_task', options: [{ key: 'done', label: 'Done' }], default_option: 'done' });

describe('selection helpers', () => {
  it('offers all, FYI, recommended, stale and one entry per type present', () => {
    const a = assumption();
    const q = item({ default_option: 'b' });
    const s = item({ stale_reason: 'its task is done' });
    const gone = item({ status: 'resolved' });
    const choices = selectChoices([a, q, s, gone, approval()], label);
    const ids = Object.fromEntries(choices.map((c) => [c.key, c.ids.length]));
    expect(ids).toEqual({
      all: 4,
      // A stale item is FYI (VM-2080), as Needs me leaves it out.
      fyi: 2,
      recommended: 2,
      stale: 1,
      'type:assumption': 1,
      'type:question': 2,
      'type:approval': 1,
    });
  });

  it('counts each action and never counts protected items for accept', () => {
    const counts = actionCounts([assumption(), assumption(), item({ default_option: 'a' }), approval(), check()]);
    expect(counts).toEqual({ acknowledge: 2, accept_recommended: 3, resolve: 5, discuss: 5 });
  });

  it('reads the selection and the head state', () => {
    expect(selectionText([assumption(), assumption(), item({})], label)).toBe('2 Agent decisions · 1 Questions');
    expect(checkState(['a', 'b'], new Set(['a']))).toBe('some');
    expect(checkState(['a', 'b'], new Set(['a', 'b']))).toBe('all');
    expect(checkState([], new Set(['a']))).toBe('none');
    expect(resultText({ applied: 10, skipped: 0, failed: 1 })).toBe('10 applied · 1 failed');
  });
});

const render = (action: InboxBulkAction, items: InboxItem[]) =>
  renderToString(
    <QueryClientProvider client={new QueryClient()}>
      <BulkConfirmDialog
        action={action}
        items={items}
        typeLabel={label}
        busy={false}
        error={null}
        onCancel={() => {}}
        onApply={() => {}}
      />
    </QueryClientProvider>,
  );

describe('BulkConfirmDialog', () => {
  it('names counts per type, the picked options and the skipped owner checks', () => {
    const html = render('accept_recommended', [
      assumption(),
      assumption(),
      item({ default_option: 'a', recommended_option: 'b' }),
      check(),
    ]);
    expect(html).toContain('Apply “Accept recommended” to 3 of 4 items?');
    expect(html).toContain('answered with SQLite');
    expect(html).toContain('answered with OK');
    expect(html).toContain('skipped: owner checks are never accepted in bulk');
    expect(html).toContain('Gated approvals and owner checks are never approved in bulk.');
  });

  it('lists every item with its own answer when the same key means different things (VM-2656)', () => {
    const ask = (title: string, answer: string) =>
      item({
        title,
        options: [
          { key: 'a', label: answer },
          { key: 'b', label: 'Something else' },
        ],
        recommended_option: 'a',
      });
    const [db, drop] = [ask('Which DB?', 'Postgres'), ask('Drop the import?', 'Yes, delete it for good')];
    const text = render('accept_recommended', [db, drop, assumption()]).replace(/<[^>]+>/g, '');
    expect(text).toContain('Which DB? → Postgres');
    expect(text).toContain('Drop the import? → Yes, delete it for good');
    expect(text).not.toContain('answered with Postgres');
    // One answer for all of a type is said once.
    expect(text).toContain('answered with OK');
    expect(render('accept_recommended', [db, ask('And here?', 'Postgres')])).not.toContain('bulk-answers');
  });

  it('resolve asks for a reason when approvals or owner checks are selected', () => {
    const html = render('resolve', [approval(), item({})]);
    expect(html).toContain('to 1 of 2 items?');
    expect(html).toContain('Reason (needed for 1 gated approval or owner check, at least 20 characters)');
  });
});

describe('BulkResultLine: a Retry that failed (VM-2995)', () => {
  const failed: BulkOutcome = {
    action: 'resolve',
    dry_run: false,
    applied: 1,
    skipped: 0,
    failed: 2,
    results: [
      { id: 'A', outcome: 'applied' },
      { id: 'B', outcome: 'failed', message: 'The item is locked.' },
      { id: 'C', outcome: 'failed', message: 'The item is locked.' },
    ] as BulkOutcome['results'],
    reason: 'not needed any more',
  };
  const line = (error: unknown, retrying = false) =>
    renderToString(<BulkResultLine result={failed} retrying={retrying} error={error} onRetry={() => {}} />);

  it('says in an alert that it was not sent and why, and keeps Retry', () => {
    const html = line(new ApiError(0, 'network_error', 'Failed to fetch'));
    expect(html).toMatch(/role="alert"[^>]*>Retry not sent: The master is not reachable\.</);
    expect(html).toContain('Resolve: 1 applied · 2 failed');
    expect(html).toContain('>Retry</button>');
    expect(html).not.toContain('aria-disabled=');
  });

  it('no alert before a Retry or while one is on its way', () => {
    expect(line(null)).not.toContain('role="alert"');
    const html = line(null, true);
    expect(html).not.toContain('role="alert"');
    expect(html).toContain('aria-disabled="true"');
    expect(html).toContain('>Retrying…</button>');
  });

  it('partly sent: says so, and the next Retry sends only the rest', () => {
    const e = new BulkPartialError(['B'], new ApiError(0, 'network_error', 'Failed to fetch'));
    expect(line(e)).toContain('Retry stopped: 1 sent; the rest not: The master is not reachable.');
    const rest = withoutSent(failed, e.done);
    expect(rest.failed).toBe(1);
    expect(retryRequest(rest)).toEqual({ action: 'resolve', ids: ['C'], reason: 'not needed any more' });
  });
});
