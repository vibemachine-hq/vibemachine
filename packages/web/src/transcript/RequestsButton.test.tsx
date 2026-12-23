// The chat header's requests button and panel (task VM-1363): what it counts and lists, rendered without a browser.
import type { ChatRequest } from '@vibem/shared';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { ReactNode } from 'react';
import { renderToString } from 'react-dom/server';
import { MemoryRouter } from 'react-router';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { fullTime } from '../ui/format.js';
import { chatRequestsKey } from './chatRequestParts.js';
import { recentResult, requestsPanel, RequestsButton, RequestsPanelBody, untilText } from './RequestsButton.js';

const NOW = Date.parse('2026-12-08T12:00:00.000Z');
// The components read the clock (useNow): pin it to the fixtures' NOW, never wall time (VM-2101: the fixtures expired).
beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'], now: NOW });
});
afterEach(() => {
  vi.useRealTimers();
});
const RUN = '01M97Z0000000000000000000R';
let seq = 0;
const req = (over: Partial<ChatRequest> = {}): ChatRequest => ({
  id: `01M97Z00000000000000000${String(++seq).padStart(3, '0')}`,
  project_id: '01M97Z0000000000000000000P',
  run_id: RUN,
  kind: 'follow_up',
  spec: {
    when: { on: 'task_done', task: 'VM-1355', task_id: '01M97Z0000000000000000000T' },
    instruction: 'Check the deploy and tell the owner.',
  },
  state: 'pending',
  answer: null,
  summary: null,
  resolved_by: null,
  delivered_to: null,
  created_by: 'controller:01M97Z0000000000000000000P',
  created_at: '2026-12-08T10:00:00.000Z',
  resolved_at: null,
  expires_at: '2026-12-15T10:00:00.000Z',
  ...over,
});

function render(node: ReactNode, items?: ChatRequest[]) {
  const qc = new QueryClient();
  if (items) qc.setQueryData(chatRequestsKey(RUN), items);
  return renderToString(
    <MemoryRouter>
      <QueryClientProvider client={qc}>{node}</QueryClientProvider>
    </MemoryRouter>,
  );
}
const text = (html: string) =>
  html
    .replace(/<[^>]+>/g, '')
    .replace(/&quot;/g, '"')
    .replace(/&#x27;/g, "'");

const items = () => {
  seq = 0;
  return [
    req(),
    // Time-based: fires before the task-based one, so it is listed first.
    req({
      spec: { when: { on: 'time', at: '2026-12-08T18:00:00.000Z' }, instruction: 'Look at the queue.' },
      expires_at: '2026-12-08T19:00:00.000Z',
    }),
    // An earlier session's follow-up: listed (and cancelled) here too.
    req({ run_id: '01M97Z0000000000000000000S', spec: { when: { on: 'deployed' }, instruction: 'Smoke-test prod.' } }),
    req({ kind: 'plan', spec: { title: 'Lane plan for M19', items: [] } }),
    req({ kind: 'secret', spec: { name: 'DEPLOY_KEY', type: 'token' } }),
    // Not waiting for the owner: not counted.
    req({ kind: 'progress', spec: { ref: { type: 'job', id: 'j1' } } }),
    req({ kind: 'table', state: 'answered', spec: { title: 't', rows: [] } }),
    // Recent: fired with a result, cancelled; and one older than 7 days (left out).
    req({
      state: 'answered',
      spec: { when: { on: 'task_merged', task: 'VM-1340', task_id: 'x' }, instruction: 'Verify.' },
      answer: {
        fired_at: '2026-12-08T09:00:00.000Z',
        met: true,
        note: 'VM-1340 merged',
        results: [{ item: 'result', status: 'applied', note: 'verified on main' }],
      },
      resolved_at: '2026-12-08T09:00:00.000Z',
    }),
    req({ state: 'cancelled', summary: 'dismissed by the owner', resolved_at: '2026-12-07T09:00:00.000Z' }),
    req({ state: 'expired', summary: 'expired unanswered', resolved_at: '2026-11-20T09:00:00.000Z' }),
  ];
};

describe('requests panel model (VM-1363)', () => {
  it('counts armed follow-ups and requests that wait for the owner; recent ones of 7 days apart', () => {
    const p = requestsPanel(items(), NOW);
    expect(p.followUps.map((r) => (r.spec as { instruction: string }).instruction)).toEqual([
      'Look at the queue.',
      'Check the deploy and tell the owner.',
      'Smoke-test prod.',
    ]);
    expect(p.open.map((r) => r.kind)).toEqual(['plan', 'secret']);
    expect(p.count).toBe(2);
    expect(p.recent.map((r) => r.state)).toEqual(['answered', 'cancelled']);
    expect(requestsPanel([], NOW)).toEqual({ followUps: [], open: [], recent: [], count: 0 });
  });

  it('says when a follow-up stops waiting and what became of a recent one', () => {
    expect(untilText('2026-12-08T12:20:00.000Z', NOW)).toBe('in 20 min');
    expect(untilText('2026-12-08T19:00:00.000Z', NOW)).toBe('in 7 h');
    expect(untilText('2026-12-15T10:00:00.000Z', NOW)).toBe('in 7 d');
    expect(untilText('2026-12-08T11:00:00.000Z', NOW)).toBe('now');
    const [fired, cancelled] = requestsPanel(items(), NOW).recent;
    expect(recentResult(fired!)).toEqual({
      label: 'fired',
      tone: 'teal',
      text: 'VM-1340 merged · result: applied — verified on main',
    });
    expect(recentResult(cancelled!)).toEqual({ label: 'cancelled', tone: 'gray', text: 'dismissed by the owner' });
    const unmet = req({ state: 'answered', answer: { fired_at: 'x', met: false, note: 'the task was cancelled' } });
    expect(recentResult(unmet)).toMatchObject({ label: 'cannot happen', text: 'the task was cancelled' });
  });
});

describe('requests button and panel (VM-1363)', () => {
  it('the button shows the count; nothing when there is nothing to list', () => {
    const html = render(<RequestsButton runId={RUN} />, items());
    expect(html).toContain('data-testid="chat-requests-button"');
    expect(text(html)).toBe('2');
    expect(html).toContain('border-ac/50');
    expect(html).toContain('aria-label="Follow-ups and requests: 3 follow-ups armed, 2 requests waiting for you"');
    expect(render(<RequestsButton runId={RUN} />, [])).toBe('');
    // Only follow-ups: their number in grey (VM-2762).
    const armed = render(<RequestsButton runId={RUN} />, items().slice(0, 3));
    expect(text(armed)).toBe('3');
    expect(armed).not.toContain('text-ac');
    // Only recent ones: the button stays (no badge), so the history is reachable.
    const recentOnly = render(<RequestsButton runId={RUN} />, items().slice(7, 8));
    expect(recentOnly).toContain('chat-requests-button');
    expect(recentOnly).not.toContain('chat-requests-count');
  });

  it('the panel: conditions in words with instruction, times and Cancel; open requests with Show; recent collapsed', () => {
    const html = render(<RequestsPanelBody panel={requestsPanel(items(), NOW)} now={NOW} onJump={() => {}} />);
    const t = text(html);
    expect(t).toContain('Follow-ups (3)');
    expect(t).toContain(`at ${fullTime('2026-12-08T18:00:00.000Z')}`);
    expect(t).toContain('Look at the queue.');
    expect(t).toContain('stops waiting in 7 h');
    expect(t).toContain('VM-1355 done');
    expect(t).toContain('Smoke-test prod.');
    expect(t.match(/Cancel/g)).toHaveLength(3);
    expect(t).toContain('Open requests (2)');
    expect(t).toContain('PlanLane plan for M19');
    expect(t).toContain('SecretSecret');
    expect(t.match(/Show/g)).toHaveLength(2);
    expect(html).toMatch(/<details[^>]*data-testid="chat-requests-recent"(?![^>]*open)/);
    expect(t).toContain('Recent (2, last 7 days)');
    expect(t).toContain('verified on main');
    expect(t).not.toContain('expired unanswered');
  });

  it('nothing armed: says so', () => {
    seq = 0;
    const t = text(render(<RequestsPanelBody panel={requestsPanel([], NOW)} now={NOW} onJump={() => {}} />));
    expect(t).toContain('Follow-ups (0)None armed.');
  });
});
