// The work cycle phase line of `workflow.mode` direct (VM-1787): its words from `GET /projects/:id/next-mode`.
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { renderToString } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { nextModeKey, phaseText, ProjectPhaseLine } from './phase.js';

const NOW = Date.parse('2026-12-13T12:00:00Z');
const view = (current: 'dev' | 'merge' | 'test' | 'idle', reason: string, devSince: string | null = null) => ({
  reason,
  phase: { current, dev_since: devSince, max_hours: 4 },
});

describe('work cycle phase (VM-1787)', () => {
  it('names the phase, how long a dev phase runs of its limit, and why the next start waits', () => {
    expect(
      phaseText(view('dev', 'dev phase: waiting for 1 dev run, then merge and test', '2026-12-13T10:48:00Z'), NOW),
    ).toEqual({
      phase: 'dev',
      head: 'Dev phase · 1 h 12 min of 4 h',
      reason: 'waiting for 1 dev run, then merge and test',
    });
    expect(phaseText(view('merge', 'merge phase: 1 merge run active, then the test phase'), NOW)).toEqual({
      phase: 'merge',
      head: 'Merge phase',
      reason: '1 merge run active, then the test phase',
    });
    expect(phaseText(view('test', 'test phase: after the merge phase'), NOW)?.head).toBe('Test phase');
    expect(phaseText(view('dev', 'dev phase: more dev work', '2026-12-13T11:25:00Z'), NOW)?.head).toBe(
      'Dev phase · 35 min of 4 h',
    );
    expect(phaseText(view('idle', 'no work in any mode'), NOW)).toEqual({
      phase: 'idle',
      head: 'Idle',
      reason: 'no work in any mode',
    });
  });

  it('shows nothing in parallel mode (no phase) or before the answer', () => {
    expect(phaseText({ reason: 'dev work is ready' }, NOW)).toBeNull();
    expect(phaseText(undefined, NOW)).toBeNull();
    const client = new QueryClient();
    expect(
      renderToString(
        <QueryClientProvider client={client}>
          <ProjectPhaseLine projectId="p1" />
        </QueryClientProvider>,
      ),
    ).toBe('');
  });

  it('renders the line from the cached answer', () => {
    const client = new QueryClient();
    client.setQueryData(nextModeKey('p1'), view('merge', 'merge phase: a merge task is waiting'));
    const html = renderToString(
      <QueryClientProvider client={client}>
        <ProjectPhaseLine projectId="p1" />
      </QueryClientProvider>,
    );
    expect(html).toContain('data-phase="merge"');
    expect(html.replaceAll('<!-- -->', '')).toContain('Merge phase:</span> a merge task is waiting');
  });
});
