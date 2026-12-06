// Sleeping sessions wake on their scheduled wake-ups (VM-958).
import type { Run } from '@vibem/shared';
import { describe, expect, it } from 'vitest';
import { SessionWakeups, wakeMessage } from './wakeups.js';

const NOW = Date.parse('2026-12-06T15:00:00.000Z');
const run = (id: string, mode: Run['mode']) => ({ id, mode, status: 'idle' }) as Run;

describe('SessionWakeups (VM-958)', () => {
  it('resumes a sleeping session once its wake-up is due, once per wake-up', async () => {
    let now = NOW;
    const wakes: Record<string, { at: string; reason: string | null } | null> = {
      C: { at: '2026-12-06T15:10:00.000Z', reason: 'check the gate' },
      H: { at: '2026-12-06T14:50:00.000Z', reason: null },
      W: { at: '2026-12-06T14:00:00.000Z', reason: 'dev runs never sleep' },
      N: null,
    };
    const resumed: [string, string][] = [];
    const w = new SessionWakeups({
      sleeping: () => [run('C', 'controller'), run('H', 'chat'), run('W', 'dev'), run('N', 'chat')],
      wakeOf: (id) => wakes[id] ?? null,
      resume: (r, msg) => {
        resumed.push([r.id, msg]);
        return Promise.resolve();
      },
      now: () => now,
    });
    // The chat's wake-up passed while it slept: resumed now; the controller's is 10 min away; work runs are not sessions.
    expect(await w.tick()).toEqual(['H']);
    expect(resumed[0]).toEqual(['H', wakeMessage(null)]);
    expect(await w.tick()).toEqual([]);
    now = Date.parse('2026-12-06T15:10:00.000Z');
    expect(await w.tick()).toEqual(['C']);
    expect(resumed[1]![1]).toMatch(/^Scheduled wake-up \(check the gate\): the session slept/);
    // A new wake-up of the same session (it slept again) is used again.
    wakes['C'] = { at: '2026-12-06T15:30:00.000Z', reason: 'again' };
    now = Date.parse('2026-12-06T15:31:00.000Z');
    expect(await w.tick()).toEqual(['C']);
  });

  it('a failed resume is logged and not retried for the same wake-up', async () => {
    const log: string[] = [];
    let calls = 0;
    const w = new SessionWakeups({
      sleeping: () => [run('C', 'controller')],
      wakeOf: () => ({ at: '2026-12-06T14:00:00.000Z', reason: null }),
      resume: () => {
        calls++;
        return Promise.reject(new Error('no node can take the run'));
      },
      now: () => NOW,
      log: (msg, data) => log.push(`${msg}: ${String(data.error)}`),
    });
    expect(await w.tick()).toEqual([]);
    expect(await w.tick()).toEqual([]);
    expect(calls).toBe(1);
    expect(log).toEqual(['waking a sleeping session failed: no node can take the run']);
  });
});
