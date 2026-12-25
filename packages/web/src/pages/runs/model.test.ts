import { describe, expect, it } from 'vitest';
import type { Run, RunGitStatus } from '@vibem/shared';
import {
  activeTestSessions,
  branchLines,
  canSteer,
  canStop,
  isFailedLike,
  listModeOptions,
  oomRetries,
  oomRetryQuery,
  peakMemoryText,
  parseRunFilter,
  runDuration,
  runListQuery,
  shortRun,
  taskMergeLines,
  limitsChange,
} from './model.js';

describe('runs list model (task 66)', () => {
  it('parses filters from the URL, ignoring unknown values', () => {
    expect(parseRunFilter(new URLSearchParams('status=failed&mode=test'))).toEqual({ group: 'failed', mode: 'test' });
    expect(parseRunFilter(new URLSearchParams('status=x&mode=y'))).toEqual({ group: 'all', mode: null });
    // Research runs (VM-224) recorded before VM-1841: a saved link still filters them.
    expect(parseRunFilter(new URLSearchParams('mode=research'))).toEqual({ group: 'all', mode: 'research' });
    expect(parseRunFilter(new URLSearchParams('status=other')).group).toBe('stopped'); // old links (task 342)
  });

  it('offers no research/design mode, but keeps one a saved link selected (VM-1841)', () => {
    expect(listModeOptions(null)).toEqual(['dev', 'test', 'merge', 'controller', 'chat']);
    expect(listModeOptions('test')).toEqual(['dev', 'test', 'merge', 'controller', 'chat']);
    expect(listModeOptions('design')).toEqual(['dev', 'test', 'merge', 'controller', 'chat', 'design']);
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

  it('is looked up among the runs created right after the kill, not the newest ones (VM-2735)', () => {
    expect(oomRetryQuery({ project_id: 'P', ended_at: '2026-12-20T10:00:00.000Z' })).toEqual({
      project: 'P',
      limit: 100,
      filter: { created_at: { gte: '2026-12-20T10:00:00.000Z', lte: '2026-12-20T10:10:00.000Z' } },
    });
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

describe('run page status texts (VM-391, VM-392, VM-393)', () => {
  const created = '2026-12-03T10:00:00.000Z';
  const started = '2026-12-03T10:01:00.000Z';
  it('never reads "queued" once a run ended before it started', async () => {
    const { startFact } = await import('./model.js');
    const base = { created_at: created, started_at: null, ended_at: null };
    expect(startFact({ ...base, status: 'queued' })).toEqual({ k: 'queued', at: created });
    expect(startFact({ ...base, status: 'failed', ended_at: started })).toEqual({ k: 'created', at: created });
    expect(startFact({ ...base, status: 'stopped' })).toEqual({ k: 'created', at: created });
    expect(startFact({ ...base, status: 'running', started_at: started })).toEqual({ k: 'started', at: started });
  });
  it('a run that never started has no usage; one with tokens or a start has', async () => {
    const { noUsage } = await import('./model.js');
    const zero = { input: 0, output: 0, cache_read: 0, cache_write: 0, cost_usd: 0 } as Run['usage'];
    expect(noUsage({ started_at: null, usage: zero })).toBe(true);
    expect(noUsage({ started_at: started, usage: zero })).toBe(false);
    expect(noUsage({ started_at: null, usage: { ...zero, input: 5 } })).toBe(false);
  });
  it('minutes past the deadline and whether −30 still lowers the limit', async () => {
    const { minutesOver, canShorten } = await import('./model.js');
    const now = Date.parse(started) + 107 * 60_000;
    expect(minutesOver(started, 60, now)).toBe(47);
    expect(minutesOver(started, 120, now)).toBe(0);
    expect(canShorten(60, 107)).toBe(false); // over the limit: −30 is disabled
    expect(canShorten(110, 107)).toBe(false); // 112 (the minutes run + 5) is above 110
    expect(canShorten(120, 107)).toBe(true); // lowers to the minutes run + 5
    expect(canShorten(180, 107)).toBe(true);
    expect(canShorten(null, 10)).toBe(true);
  });
});

describe('branchLines (VM-944)', () => {
  const SHA1 = 'a'.repeat(40);
  const SHA2 = 'b'.repeat(40);
  const SHA3 = 'c'.repeat(40);
  const repo = (over: Partial<RunGitStatus['repos'][number]> = {}): RunGitStatus['repos'][number] => ({
    repo: 'workspace',
    branch: 'vibem/run-01',
    commits: 0,
    sha: null,
    message: null,
    pushed: null,
    unpushed: 0,
    error: null,
    ...over,
  });
  const text = (r: RunGitStatus['repos'][number]) =>
    branchLines({ repos: [r] })[0]!
      .parts.map((p) => p.text)
      .join(' · ');

  it('before the first push: the local commits, not pushed yet, and the newest sha', () => {
    expect(text(repo())).toBe('no commits yet');
    expect(text(repo({ commits: 3, sha: SHA3, unpushed: 3 }))).toBe('3 local commits, not pushed yet · ccccccc');
    expect(text(repo({ commits: 1, sha: SHA1, unpushed: 1 }))).toBe('1 local commit, not pushed yet · aaaaaaa');
    const [line] = branchLines({ repos: [repo({ commits: 3, sha: SHA3, unpushed: 3 })] });
    expect(line).toMatchObject({ repo: 'workspace', branch: 'vibem/run-01', error: null });
    expect(line!.parts[1]).toEqual({ text: 'ccccccc', sha: SHA3 });
  });

  it('after a push: the pushed sha, then newer local commits', () => {
    const pushed = { branch: 'vibem/run-01', sha: SHA1, at: '2026-12-06T10:00:00.000Z', by: 'agent' as const };
    expect(text(repo({ commits: 1, sha: SHA1, pushed, unpushed: 0 }))).toBe('pushed aaaaaaa');
    expect(text(repo({ commits: 3, sha: SHA3, pushed, unpushed: 2 }))).toBe(
      'pushed aaaaaaa · 2 newer local commits · ccccccc',
    );
    expect(text(repo({ commits: 2, sha: SHA2, pushed, unpushed: null }))).toBe(
      'pushed aaaaaaa · local branch differs · bbbbbbb',
    );
  });

  it('a repo the node could not read keeps its error and the pushed sha', () => {
    const pushed = { branch: 'vibem/run-01', sha: SHA1, at: '2026-12-06T10:00:00.000Z', by: 'node' as const };
    const [line] = branchLines({ repos: [repo({ pushed, unpushed: null, error: 'session repo rejected' })] });
    expect(line!.parts.map((p) => p.text)).toEqual(['pushed aaaaaaa']);
    expect(line!.error).toBe('session repo rejected');
    expect(text(repo({ error: 'x', unpushed: null }))).toBe('local commits unknown');
  });
});

describe('taskMergeLines (VM-1648)', () => {
  it('lists this run’s per-task merges oldest first with the changed path count', () => {
    const m = (run_id: string | null, at: string, paths: string[] = []) => ({
      sha: `sha-${at}`,
      at,
      run_id,
      base: 'develop',
      paths,
    });
    expect(
      taskMergeLines('R', [
        { key: 'VM-2', merged: { workspace: m('R', '2026-12-12T09:00:00Z', ['a']) } },
        {
          key: 'VM-1',
          merged: { workspace: m('R', '2026-12-12T08:00:00Z'), internal: m('X', '2026-12-12T08:30:00Z') },
        },
        { key: 'VM-3', merged: null },
      ]),
    ).toEqual([
      {
        key: 'VM-1',
        repo: 'workspace',
        sha: 'sha-2026-12-12T08:00:00Z',
        base: 'develop',
        at: '2026-12-12T08:00:00Z',
        paths: 0,
      },
      {
        key: 'VM-2',
        repo: 'workspace',
        sha: 'sha-2026-12-12T09:00:00Z',
        base: 'develop',
        at: '2026-12-12T09:00:00Z',
        paths: 1,
      },
    ]);
  });
});

describe('limitsChange: the Live limits dialog (VM-2620)', () => {
  const lim = { cpus: 2, memory_mb: 2048 };
  it('says that an emptied limit cannot be removed while the run is on', () => {
    const r = limitsChange(lim, '', '2048');
    expect(r).toMatchObject({ change: {}, mem: null });
    expect(r.cpus).toContain('CPU limit cannot be removed while the run is on');
    expect(limitsChange(lim, '2', ' ').mem).toContain('memory limit cannot be removed');
  });

  it('sends only what changed; a limit the run does not have may stay empty', () => {
    expect(limitsChange(lim, '1.5', '2048')).toEqual({ change: { cpus: 1.5 }, cpus: null, mem: null });
    expect(limitsChange(lim, '2', '2048').change).toEqual({});
    expect(limitsChange({ cpus: null, memory_mb: null }, '', '512')).toEqual({
      change: { memory_mb: 512 },
      cpus: null,
      mem: null,
    });
  });

  it('names a value out of range', () => {
    const r = limitsChange(lim, '0', '63');
    expect(r.change).toEqual({});
    expect(r.cpus).toContain('above 0');
    expect(r.mem).toContain('at least 64');
  });
});
