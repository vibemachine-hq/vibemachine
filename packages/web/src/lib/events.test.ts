// Live updates (VM-2094): a refused events socket is told apart from a master that is down by a REST health probe.
import { describe, expect, it } from 'vitest';
import { masterReachable, notLiveMark, POLL_MS, PROBE_AFTER } from './events.js';

describe('masterReachable (VM-2094)', () => {
  const answer = (status: number) => (async () => new Response('{}', { status })) as unknown as typeof fetch;
  it('a health answer means up; an error status or a network failure means down', async () => {
    expect(await masterReachable(answer(200))).toBe(true);
    expect(await masterReachable(answer(502))).toBe(false);
    const fail = (async () => {
      throw new TypeError('Failed to fetch');
    }) as unknown as typeof fetch;
    expect(await masterReachable(fail)).toBe(false);
  });
  it('probes after a few failed attempts and polls at a modest pace', () => {
    expect(PROBE_AFTER).toBeGreaterThanOrEqual(2);
    expect(POLL_MS).toBeGreaterThanOrEqual(10_000);
  });
});

describe('notLiveMark (VM-2177)', () => {
  it('names a dropped or refused socket, nothing while live or connecting', () => {
    expect(notLiveMark('reconnecting')).toBe('reconnecting');
    expect(notLiveMark('degraded')).toBe('polling');
    expect(notLiveMark('live')).toBeNull();
    expect(notLiveMark('connecting')).toBeNull();
  });
});
