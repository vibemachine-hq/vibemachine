import { describe, expect, it } from 'vitest';
import { chatRequestMessage, CHAT_REQUEST_UNANSWERABLE } from './chat-request.js';
import { ChatRequestProgressSpec, durationText, progressSummary, progressTitle } from './chat-request-progress.js';

describe('progress spec (VM-1001)', () => {
  const ref = { type: 'job', id: '01M96Z00000000000000000J0B' } as const;

  it('follows a job or a run; the title defaults from the reference', () => {
    expect(ChatRequestProgressSpec.parse({ ref })).toEqual({ ref });
    expect(ChatRequestProgressSpec.safeParse({ ref: { type: 'pipeline', id: ref.id } }).success).toBe(false);
    expect(ChatRequestProgressSpec.safeParse({ ref: { type: 'run', id: 'nope' } }).success).toBe(false);
    expect(progressTitle({ ref })).toBe(`Job ${ref.id}`);
    expect(CHAT_REQUEST_UNANSWERABLE).toContain('progress');
  });

  it('summarises the outcome; the session reads it as a finish message', () => {
    const base = { ref, started_at: null, ended_at: null, retries: 0 };
    expect(progressSummary({ ...base, status: 'succeeded', ok: true, error: null, duration_s: 45 })).toBe(
      'succeeded in 45s',
    );
    expect(
      progressSummary({ ...base, status: 'failed', ok: false, error: 'exit 1', duration_s: 3725, retries: 2 }),
    ).toBe('failed after 1h 2m: exit 1 · retried 2×');
    expect(durationText(125)).toBe('2m 5s');
    const answer = { ...base, status: 'cancelled', ok: false, error: null, duration_s: null };
    const msg = chatRequestMessage({ id: 'R1', kind: 'progress', spec: { ref, title: 'Sync' } }, answer);
    expect(msg.split('\n')[0]).toBe('[chat request R1 finished] Sync → cancelled');
  });
});
