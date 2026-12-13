// "Finish and stop" (VM-1713): who may be asked, the finishing note with its Cancel, the list pill.
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { Run } from '@vibem/shared';
import type { ReactNode } from 'react';
import { renderToString } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { canFinish, FinishingNote, finishingText } from './RunStop.js';
import { FinishingPill } from './RunsPage.js';

const now = Date.parse('2026-12-12T10:12:00.000Z');
const finish_request = {
  actor: 'owner',
  reason: 'requested by owner',
  task_key: 'VM-12',
  at: '2026-12-12T10:00:00.000Z',
  until: '2026-12-12T10:30:00.000Z',
};
const run = {
  id: '01JRUN00000000000000ABCDEF',
  mode: 'dev',
  status: 'running',
  stamps: { finish_request },
} as unknown as Run;

const html = (node: ReactNode) =>
  renderToString(<QueryClientProvider client={new QueryClient()}>{node}</QueryClientProvider>);

describe('Finish and stop (VM-1713)', () => {
  it('is offered for running task runs without a pending request or stop', () => {
    const plain = { mode: 'dev', status: 'running', stamps: {} } as unknown as Run;
    expect(canFinish(plain)).toBe(true);
    expect(canFinish({ ...plain, mode: 'research' })).toBe(true);
    expect(canFinish({ ...plain, mode: 'chat' })).toBe(false);
    expect(canFinish({ ...plain, mode: 'controller' })).toBe(false);
    expect(canFinish({ ...plain, status: 'queued' })).toBe(false);
    expect(canFinish(run)).toBe(false);
    expect(canFinish({ ...plain, stamps: { soft_stop: {} } } as unknown as Run)).toBe(false);
  });

  it('says which task, who asked and since when; nothing once ended', () => {
    expect(finishingText(run, now)).toBe('finishing VM-12: stops after this task (requested by owner, 12 min ago)');
    expect(
      finishingText({ ...run, stamps: { finish_request: { ...finish_request, task_key: null } } } as Run, now),
    ).toBe('finishing its task: stops after this task (requested by owner, 12 min ago)');
    expect(finishingText({ ...run, status: 'succeeded' }, now)).toBeNull();
    expect(finishingText({ ...run, stamps: {} } as unknown as Run, now)).toBeNull();
  });

  it('the run page note has a Cancel; read-only and soft-stopped runs have none; the list shows a pill', () => {
    const note = html(<FinishingNote run={run} />);
    expect(note).toContain('data-testid="run-finishing"');
    expect(note).toContain('finishing VM-12: stops after this task (requested by owner');
    expect(note).toContain('aria-label="Cancel Finish and stop"');
    expect(html(<FinishingNote run={run} readOnly />)).not.toContain('Cancel Finish and stop');
    const stopping = { ...run, stamps: { finish_request, soft_stop: { kind: 'finish' } } } as unknown as Run;
    expect(html(<FinishingNote run={stopping} />)).not.toContain('Cancel Finish and stop');
    expect(html(<FinishingNote run={{ ...run, status: 'succeeded' }} />)).toBe('');
    expect(html(<FinishingPill run={run} />)).toContain('finishing');
    expect(html(<FinishingPill run={{ ...run, stamps: {} } as unknown as Run} />)).toBe('');
  });
});
