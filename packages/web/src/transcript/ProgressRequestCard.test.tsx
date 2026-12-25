import type { ChatProgressStatus, ChatRequest } from '@vibem/shared';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { renderToString } from 'react-dom/server';
import { MemoryRouter } from 'react-router';
import { describe, expect, it } from 'vitest';
import { ChatRequestCard } from './ChatRequestCard.js';
import { elapsedS, progressKey, splitLogLine, statusTone } from './ProgressRequestCard.js';

const JOB = '01M96Z00000000000000000J0B';

const req = (over: Partial<ChatRequest>): ChatRequest => ({
  id: '01M96Z0000000000000000000A',
  project_id: '01M96Z0000000000000000000P',
  run_id: '01M96Z0000000000000000000R',
  kind: 'progress',
  spec: { ref: { type: 'job', id: JOB }, title: 'Job package_sync', what: 'Installing **jq** on every node' },
  state: 'pending',
  answer: null,
  summary: null,
  resolved_by: null,
  delivered_to: null,
  created_by: 'controller:01M96Z0000000000000000000P',
  created_at: '2026-12-07T01:00:00.000Z',
  resolved_at: null,
  expires_at: '2026-12-14T01:00:00.000Z',
  ...over,
});

const running: ChatProgressStatus = {
  ref: { type: 'job', id: JOB },
  label: 'package_sync',
  status: 'running',
  ended: false,
  ok: false,
  percent: 40,
  message: 'nix profile',
  error: null,
  created_at: '2026-12-07T01:00:00.000Z',
  started_at: '2026-12-07T01:00:05.000Z',
  ended_at: null,
  log: ['fetching jq 1.7.1', 'building profile'],
  can_stop: true,
  can_retry: false,
  open_path: `/jobs?job=${JOB}`,
  project: null,
};

function render(r: ChatRequest, status?: ChatProgressStatus) {
  const qc = new QueryClient();
  if (status) qc.setQueryData(progressKey(r), status);
  return renderToString(
    <MemoryRouter>
      <QueryClientProvider client={qc}>
        <ChatRequestCard request={r} />
      </QueryClientProvider>
    </MemoryRouter>,
  );
}

describe('progress card (VM-1001)', () => {
  it('while it goes: status, progress, log tail, Stop and Open; no answer form', () => {
    const html = render(req({}), running);
    expect(html).toContain('data-kind="progress"');
    expect(html).toContain('data-state="pending"');
    expect(html).toContain('Job package_sync');
    expect(html).toContain('jq</strong> on every node');
    expect(html).toContain('>running<');
    expect(html).toContain('40% · nix profile');
    expect(html).toContain('building profile');
    expect(html).toContain('>Stop<');
    expect(html).not.toContain('>Retry<');
    expect(html).toContain(`href="/jobs?job=${JOB}"`);
    expect(html).not.toContain('Send answer');
    // Nothing for the owner to answer (VM-2762): watched, in the normal frame.
    expect(html).toContain('Watching for the controller');
    expect(html).not.toContain('data-asks');
    expect(html).not.toContain('border-ac');
  });

  it('log lines show the clock time, the day in the tooltip (VM-2762)', () => {
    const at = '2026-12-23T01:07:16.314Z';
    expect(splitLogLine(`${at}  placement ok`)).toEqual({ at, text: 'placement ok' });
    expect(splitLogLine('building profile')).toEqual({ at: null, text: 'building profile' });
    const html = render(req({}), { ...running, log: [`${at}  placement ok`, 'plain'] });
    expect(html).toMatch(/<time [^>]*title="[^"]*2026, \d\d:07:16">\d\d:07:16<\/time>/);
    expect(html).not.toContain(`>${at}`);
  });

  it('finished without success: the error, what the session was told and Retry', () => {
    const failed: ChatProgressStatus = {
      ...running,
      status: 'failed',
      ended: true,
      error: 'nix: download failed',
      ended_at: '2026-12-07T01:02:10.000Z',
      can_stop: false,
      can_retry: true,
    };
    const html = render(
      req({
        state: 'answered',
        answer: { ref: running.ref, status: 'failed', ok: false, error: 'nix: download failed', retries: 0 },
        summary: 'failed after 2m 5s: nix: download failed',
      }),
      failed,
    );
    expect(html).toContain('data-state="answered"');
    expect(html).toContain('nix: download failed');
    expect(html).toContain('The session was told: failed after 2m 5s');
    expect(html).toContain('>Retry<');
    expect(html).not.toContain('>Stop<');
    expect(html).toContain('2m 5s');
  });

  it('a dismissed card is one line; tones and elapsed time', () => {
    expect(render(req({ state: 'cancelled', summary: 'dismissed by the owner' }))).toContain(
      'cancelled: dismissed by the owner',
    );
    expect(statusTone(running)).toBe('blue');
    expect(statusTone({ status: 'succeeded', ended: true, ok: true })).toBe('green');
    expect(statusTone({ status: 'stopped', ended: true, ok: false })).toBe('gray');
    expect(statusTone({ status: 'lost', ended: true, ok: false })).toBe('red');
    expect(elapsedS(running, Date.parse('2026-12-07T01:01:05.000Z'))).toBe(60);
  });
});
