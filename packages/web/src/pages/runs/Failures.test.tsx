// Failures card (VM-2828): open and done failures with links, the actions, who may not use them, empty and error states.
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { Diagnosis, Project } from '@vibem/shared';
import type { ComponentProps, ReactNode } from 'react';
import { renderToString } from 'react-dom/server';
import { StaticRouter } from 'react-router';
import { describe, expect, it } from 'vitest';
import {
  FailureList,
  FailuresCard,
  failuresKey,
  failuresSummary,
  failureTasks,
  OUTCOME_WORDS,
  OutcomeDialog,
} from './Failures.js';

const project = { id: 'P1', slug: 'shop', key_prefix: 'SHO', internal: false } as Project;
const RUN = '01M979WWWRNAZH1HMVQTEZXS';
const diagnosis = (over: Partial<Diagnosis>, facts: Partial<Diagnosis['facts']> = {}): Diagnosis => ({
  id: 'D1',
  project_id: 'P1',
  kind: 'run_failed',
  cause: 'run_failed:dev:agent exited',
  title: 'dev run ABCDEF failed: agent exited with code 1',
  facts: {
    run_id: `${RUN}A1`,
    mode: 'dev',
    status: 'failed',
    reason: 'agent exited with code 1',
    task_keys: ['SHO-1'],
    node: 'pi5',
    log: [],
    merge: null,
    ...facts,
  },
  target: 'project',
  status: 'held',
  count: 3,
  run_ids: [`${RUN}A1`, `${RUN}A2`],
  outcome: null,
  note: null,
  ref: null,
  notice_id: 'N1',
  created_at: '2026-12-20T10:00:00.000Z',
  last_seen_at: '2026-12-20T12:00:00.000Z',
  done_at: null,
  ...over,
});
const sent = diagnosis({ id: 'D2', status: 'sent', title: 'merge refused', last_seen_at: '2026-12-21T12:00:00.000Z' });
const done = diagnosis({ id: 'D3', status: 'done', outcome: 'bug', note: 'proxy timeout', ref: 'SHO-7' });

const render = (node: ReactNode, seed?: (c: QueryClient) => void) => {
  const c = new QueryClient();
  seed?.(c);
  return renderToString(
    <QueryClientProvider client={c}>
      <StaticRouter location="/projects/shop/runs">{node}</StaticRouter>
    </QueryClientProvider>,
  );
};
const list = (
  data: Diagnosis[] | undefined,
  over: Partial<ComponentProps<typeof FailureList>> = {},
  error: unknown = null,
) =>
  render(
    <FailureList
      project={project}
      view="open"
      owner
      q={{ data, error, isFetching: false, refetch: () => {} }}
      {...over}
    />,
  );

describe('failures card (VM-2828)', () => {
  it('filled: last seen first, with count, status and links to the runs and tasks', () => {
    const html = list([diagnosis({}), sent]);
    expect(html.indexOf('merge refused')).toBeLessThan(html.indexOf('agent exited with code 1'));
    expect(html).toContain('seen 3 times');
    expect(html).toContain(`href="/projects/shop/runs/${RUN}A1"`);
    expect(html).toContain(`href="/projects/shop/runs/${RUN}A2"`);
    expect(html).toContain('href="/projects/shop/board?task=SHO-1"');
    // Only the held one can be sent; both can get an outcome.
    expect(html.match(/>Send to the controller</g)).toHaveLength(1);
    expect(html.match(/>Record outcome…</g)).toHaveLength(2);
    expect(html).not.toContain('disabled=""');
  });

  it('done: the outcome with its note and task, no actions', () => {
    const html = list([done], { view: 'done' });
    expect(html).toContain('Bug filed');
    expect(html).toContain(': proxy timeout');
    expect(html).toContain('href="/projects/shop/board?task=SHO-7"');
    expect(html).not.toContain('Record outcome');
  });

  it('many runs fold behind a button; a reference that is no task of the project is text', () => {
    const html = list([diagnosis({ run_ids: Array.from({ length: 8 }, (_, i) => `${RUN}B${i}`), ref: 'PR 12' })]);
    expect(html.match(/data-entity="run"/g)).toHaveLength(5);
    expect(html).toContain('aria-label="Show 3 more runs"');
    expect(html).toContain('>PR 12</span>');
    expect(failureTasks({ facts: { ...sent.facts, task_keys: ['SHO-1'] }, ref: 'SHO-1' })).toEqual(['SHO-1']);
  });

  it('refused: who is not the owner reads why and gets disabled buttons', () => {
    const html = list([diagnosis({})], { owner: false });
    expect(html).toContain('>Only the owner can send a failure to the controller or record its outcome.</p>');
    expect(html).toMatch(/<button[^>]*disabled=""[^>]*>Send to the controller</);
    expect(html).toMatch(/<button[^>]*disabled=""[^>]*>Record outcome…</);
  });

  it("refused: the Controller's own failure cannot be sent to it, but gets an outcome", () => {
    const html = list([diagnosis({ target: 'global' }, { mode: 'controller' })], {
      project: { ...project, internal: true },
    });
    expect(html).toMatch(
      /<button[^>]*disabled=""[^>]*title="The Controller itself failed[^>]*>Send to the controller</,
    );
    expect(html).not.toMatch(/<button[^>]*disabled=""[^>]*>Record outcome…</);
  });

  it('empty, loading and error', () => {
    expect(list([])).toContain('No failure waits for an outcome.');
    expect(list([], { view: 'done' })).toContain('No failure has an outcome yet.');
    expect(list(undefined)).toContain('Loading…');
    const failed = list(undefined, {}, new Error('master is away'));
    expect(failed).toContain('Could not load the failures: Master is away');
    expect(failed).toContain('Retry');
    // A failed refresh keeps the rows.
    const stale = list([sent], {}, new Error('master is away'));
    expect(stale).toContain('Could not refresh the failures');
    expect(stale).toContain('merge refused');
  });

  it('the dialog offers every outcome and waits for a choice and a note', () => {
    const html = render(<OutcomeDialog diagnosis={diagnosis({})} onClose={() => {}} />);
    for (const word of Object.values(OUTCOME_WORDS)) expect(html).toContain(word);
    expect(html).toContain('Its notice in the Inbox closes.');
    expect(html).toMatch(/<button[^>]*disabled=""[^>]*>Record outcome</);
  });

  it('is closed at first, with the open and held counts', () => {
    const html = render(<FailuresCard project={project} />, (c) =>
      c.setQueryData(failuresKey('P1', 'open'), [diagnosis({}), sent]),
    );
    expect(html).toContain('2 open · 1 held');
    expect(html).toContain('aria-expanded="false"');
    expect(failuresSummary([])).toBe('no open failures');
  });
});
