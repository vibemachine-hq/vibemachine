import { describe, expect, it } from 'vitest';
import {
  activeTestSessions,
  canSteer,
  canStop,
  isFailedLike,
  oomRetries,
  peakMemoryText,
  parseRunFilter,
  runDuration,
  runListQuery,
  shortRun,
} from './model.js';

describe('runs list model (task 66)', () => {
  it('parses filters from the URL, ignoring unknown values', () => {
    expect(parseRunFilter(new URLSearchParams('status=failed&mode=test'))).toEqual({ group: 'failed', mode: 'test' });
    expect(parseRunFilter(new URLSearchParams('status=x&mode=y'))).toEqual({ group: 'all', mode: null });
    // Research runs (VM-224) are a mode of the list's select.
    expect(parseRunFilter(new URLSearchParams('mode=research'))).toEqual({ group: 'all', mode: 'research' });
    expect(parseRunFilter(new URLSearchParams('status=other')).group).toBe('stopped'); // old links (task 342)
  });

  it('builds the list query: project, status any-of, mode, cursor', () => {
    expect(runListQuery('P', { group: 'all', mode: null })).toEqual({ project: 'P', limit: 50 });
    expect(runListQuery('P', { group: 'active', mode: 'dev' }, 'c1')).toEqual({
      project: 'P',
      limit: 50,
      filter: { status: 'queued,starting,running,idle', mode: 'dev' },
      cursor: 'c1',
    });
    expect(runListQuery('P', { group: 'stopped', mode: null }).filter).toEqual({ status: 'stopped,yielded,limited' });
  });

  it('short labels and durations', () => {
    expect(shortRun('01JRUN00000000000000ABCDEF')).toBe('run 00abcdef');
    const start = '2026-11-26T10:00:00Z';
    expect(runDuration({ started_at: null, ended_at: null })).toBeNull();
    expect(runDuration({ started_at: start, ended_at: '2026-11-26T10:00:42Z' })).toBe('42s');
    expect(runDuration({ started_at: start, ended_at: '2026-11-26T10:12:00Z' })).toBe('12m');
    expect(runDuration({ started_at: start, ended_at: '2026-11-26T11:05:00Z' })).toBe('1h 05m');
    expect(runDuration({ started_at: start, ended_at: null }, Date.parse('2026-11-28T13:00:00Z'))).toBe('2d 3h');
  });

  it('stop for live runs, steer only for running Claude sessions', () => {
    expect(canStop({ status: 'queued' })).toBe(true);
    expect(canStop({ status: 'succeeded' })).toBe(false);
    expect(canSteer({ status: 'running', provider: 'claude' })).toBe(true);
    expect(canSteer({ status: 'running', provider: 'codex' })).toBe(false);
    expect(canSteer({ status: 'starting', provider: 'claude' })).toBe(false);
  });

  it('counts active test sessions for the parallel-sessions note (VM-333)', () => {
    const r = (mode: string, status: string) => ({ mode, status }) as never;
    expect(
      activeTestSessions([r('test', 'running'), r('test', 'queued'), r('test', 'succeeded'), r('dev', 'running')]),
    ).toBe(2);
    expect(activeTestSessions([])).toBe(0);
  });
});

describe('oomRetries (task VM-322)', () => {
  it('maps a run killed for memory to the run that retried it', () => {
    const limits = { cpus: 2, memory_mb: 6144, pids: 1024, disk_gb: 20 };
    const retry = {
      id: 'R2',
      resources: { limits, requests: limits, limit_source: 'oom_retry' as const, oom_retry_of: 'R1' },
    };
    const plain = { id: 'R3', resources: { limits, requests: limits } };
    const map = oomRetries([retry, plain, { id: 'R1', resources: null }]);
    expect([...map.entries()]).toEqual([['R1', retry]]);
  });
});

describe('peakMemoryText (task VM-441)', () => {
  const limits = { cpus: 2, memory_mb: 4096, pids: 1024, disk_gb: 20 };
  const resources = { limits, requests: limits };
  it('peak of the limit after the run; a dash from older nodes; nothing while it runs', () => {
    const used = { peak_memory_mb: 3993.6, limit_mb: 4096, oom: false };
    expect(peakMemoryText({ status: 'succeeded', resources, resources_used: used })).toBe('peak 3.9 GB of 4 GB');
    expect(peakMemoryText({ status: 'failed', resources, resources_used: { ...used, peak_memory_mb: 900 } })).toBe(
      'peak 900 MB of 4 GB',
    );
    expect(peakMemoryText({ status: 'succeeded', resources, resources_used: null })).toBe('peak — of 4 GB');
    expect(peakMemoryText({ status: 'running', resources, resources_used: null })).toBeNull();
    expect(peakMemoryText({ status: 'succeeded', resources: null, resources_used: null })).toBeNull();
  });
});

describe('failed-like runs (VM-400)', () => {
  it('failed and lost are failures — the Failed filter, the list expansion and the run page share one predicate', () => {
    expect(['failed', 'lost'].filter(isFailedLike)).toEqual(['failed', 'lost']);
    for (const s of ['succeeded', 'stopped', 'yielded', 'limited', 'running', 'idle'])
      expect(isFailedLike(s)).toBe(false);
    expect(parseRunFilter(new URLSearchParams('status=failed'))).toMatchObject({ group: 'failed' });
  });
});
