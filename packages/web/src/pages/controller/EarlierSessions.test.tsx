// Earlier controller sessions (task VM-96): divider labels and which runs count as earlier sessions.
import type { ChatRequest, Run } from '@vibem/shared';
import { describe, expect, it } from 'vitest';
import { earlierLabel, earlierSessions, sessionEndLabel, waitingEarlier } from './EarlierSessions.js';

const run = (id: string, extra: Partial<Run>) =>
  ({ id, mode: 'controller', status: 'stopped', reason: null, started_at: '2026-11-29T10:00:00Z', ...extra }) as Run;

describe('earlier controller sessions (task VM-96)', () => {
  it('labels why a session ended', () => {
    expect(sessionEndLabel({ status: 'stopped', reason: 'refreshed (by owner)' })).toBe('Fresh context (by owner)');
    expect(sessionEndLabel({ status: 'stopped', reason: 'refreshed (context 152k ≥ 150k)' })).toBe(
      'Fresh context (context 152k ≥ 150k)',
    );
    expect(sessionEndLabel({ status: 'stopped', reason: 'refreshed' })).toBe('Fresh context');
    expect(sessionEndLabel({ status: 'stopped', reason: 'stopped by owner' })).toBe('Stopped');
    expect(sessionEndLabel({ status: 'stopped', reason: null })).toBe('Stopped');
    expect(sessionEndLabel({ status: 'stopped', reason: 'node shutting down' })).toBe('Stopped: node shutting down');
    expect(sessionEndLabel({ status: 'failed', reason: 'claude exited 1' })).toBe('Error: claude exited 1');
    expect(sessionEndLabel({ status: 'failed', reason: null })).toBe('Error: the session failed');
    expect(sessionEndLabel({ status: 'lost', reason: 'node went away' })).toBe('Lost: node went away');
    expect(sessionEndLabel({ status: 'lost', reason: null })).toBe('Lost: its node went away');
    expect(sessionEndLabel({ status: 'lost', reason: null }, 'simple')).toBe('Lost: its machine went away');
    expect(sessionEndLabel({ status: 'limited', reason: '5-hour window' })).toBe('Usage limit: 5-hour window');
    expect(sessionEndLabel({ status: 'succeeded', reason: null })).toBe('Ended');
  });

  it('lists ended, started controller sessions other than the current one, newest first', () => {
    const runs = [
      run('A', { started_at: '2026-11-29T08:00:00Z' }),
      run('C', { started_at: '2026-11-29T12:00:00Z', status: 'running' }),
      run('B', { started_at: '2026-11-29T10:00:00Z', status: 'failed' }),
      run('D', { started_at: null, status: 'failed' }),
      run('E', { mode: 'chat', started_at: '2026-11-29T11:00:00Z' }),
      run('F', { started_at: '2026-11-29T09:00:00Z' }),
    ];
    expect(earlierSessions(runs, 'C').map((r) => r.id)).toEqual(['B', 'F', 'A']);
    expect(earlierSessions(runs, 'B').map((r) => r.id)).toEqual(['F', 'A']);
  });

  it('counts a refreshed session whose stop is still on its way as ended (VM-77)', () => {
    const runs = [
      run('A', { started_at: '2026-11-29T08:00:00Z' }),
      run('R', { started_at: '2026-11-29T10:00:00Z', status: 'idle', reason: 'refreshed (by owner)' }),
      run('X', { started_at: '2026-11-29T11:00:00Z', status: 'running', reason: null }),
    ];
    expect(earlierSessions(runs, null).map((r) => r.id)).toEqual(['R', 'A']);
  });

  it('lists the requests ended sessions left pending, and the collapsed row counts them (VM-1265)', () => {
    const req = (id: string, run_id: string, extra: Partial<ChatRequest> = {}) =>
      ({ id, run_id, kind: 'questions', state: 'pending', ...extra }) as ChatRequest;
    const items = [
      req('q', 'OLD'),
      req('p', 'OLD', { kind: 'plan' }),
      req('done', 'OLD', { state: 'answered' }),
      req('f', 'OLD', { kind: 'follow_up' }),
      req('mine', 'CUR'),
      req('x', 'OLDER'),
    ];
    // With a current session: its own and the follow-ups (in its strip) are not listed.
    expect(waitingEarlier(items, 'CUR').map((r) => r.id)).toEqual(['q', 'p', 'x']);
    // An expanded earlier session shows its own in its transcript.
    expect(waitingEarlier(items, 'CUR', new Set(['OLD'])).map((r) => r.id)).toEqual(['x']);
    // Without a current session nothing else shows the follow-ups.
    expect(waitingEarlier(items, null).map((r) => r.id)).toEqual(['q', 'p', 'f', 'mine', 'x']);
    expect(earlierLabel(1, 0)).toBe('Show earlier session (1 more)');
    expect(earlierLabel(1, 1)).toBe('Show earlier session (1 more · 1 request waiting)');
    expect(earlierLabel(2, 4)).toBe('Show earlier session (2 more · 4 requests waiting)');
  });
});
