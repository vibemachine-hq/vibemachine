import { describe, expect, it } from 'vitest';
import { cgroupCpus, e2eLoad, memoryBytes, memoryWorkers, testCpus, testWorkers } from './test-workers.mjs';

const GiB = 1024 ** 3;
const files = (map) => (path) => {
  if (path in map) return map[path];
  throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
};

describe('testWorkers (VM-530)', () => {
  it('defaults to the CPUs, capped by the CPU quota', () => {
    expect(testWorkers({}, { available: 16, cpus: undefined, memory: 32 * GiB })).toEqual({
      workers: 16,
      source: 'CPUs',
    });
    expect(testWorkers({}, { available: 16, cpus: 8, memory: 14 * GiB })).toEqual({ workers: 8, source: 'CPU quota' });
    expect(testWorkers({}, { available: 4, cpus: 8, memory: 14 * GiB }).workers).toBe(4);
  });
  it('keeps at most 3 on a small host (< 10 GiB)', () => {
    const r = testWorkers({}, { available: 4, cpus: undefined, memory: 8 * GiB });
    expect(r.workers).toBe(3);
    expect(r.source).toMatch(/small host/);
    expect(testWorkers({}, { available: 2, cpus: undefined, memory: 4 * GiB }).workers).toBe(2);
  });
  it('at most one reused worker per 1.25 GiB above 1 GiB (VM-1490)', () => {
    expect(memoryWorkers(11 * GiB)).toBe(8);
    expect(memoryWorkers(GiB)).toBe(1);
    const r = testWorkers({}, { available: 16, cpus: undefined, memory: 12 * GiB });
    expect(r).toEqual({ workers: 8, source: 'CPUs 16, memory 12 GiB: 8' });
    expect(testWorkers({}, { available: 8, cpus: undefined, memory: 11.5 * GiB }).workers).toBe(8);
  });
  it("the run's CPU limit (VIBEM_RUN_CPUS, VM-1041) caps the default; the small-host cap still applies", () => {
    expect(testWorkers({ VIBEM_RUN_CPUS: '2' }, { available: 16, cpus: undefined, memory: 32 * GiB })).toEqual({
      workers: 2,
      source: 'run CPU limit',
    });
    expect(testWorkers({ VIBEM_RUN_CPUS: '8' }, { available: 8, cpus: undefined, memory: 8 * GiB }).workers).toBe(3);
    expect(
      testWorkers({ VIBEM_RUN_CPUS: '2', VIBEM_TEST_WORKERS: '5' }, { available: 8, memory: 32 * GiB }).workers,
    ).toBe(5);
  });
  it('an explicit VIBEM_TEST_WORKERS overrides everything', () => {
    expect(testWorkers({ VIBEM_TEST_WORKERS: '12' }, { available: 2, cpus: 1, memory: GiB })).toEqual({
      workers: 12,
      source: 'VIBEM_TEST_WORKERS',
    });
    expect(testWorkers({ VIBEM_TEST_WORKERS: ' ' }, { available: 2, cpus: undefined, memory: 32 * GiB }).workers).toBe(
      2,
    );
  });
  it('rejects a value that is not a positive integer', () => {
    for (const v of ['0', '-1', '2.5', 'many'])
      expect(() => testWorkers({ VIBEM_TEST_WORKERS: v })).toThrow(/positive integer/);
  });
});

describe('cgroup probes', () => {
  it('reads the v2 CPU quota, rounded up; max = none', () => {
    expect(cgroupCpus(files({ '/sys/fs/cgroup/cpu.max': '800000 100000\n' }))).toBe(8);
    expect(cgroupCpus(files({ '/sys/fs/cgroup/cpu.max': '150000 100000' }))).toBe(2);
    expect(cgroupCpus(files({ '/sys/fs/cgroup/cpu.max': 'max 100000' }))).toBeUndefined();
  });
  it('falls back to the v1 quota', () => {
    const v1 = { '/sys/fs/cgroup/cpu/cpu.cfs_quota_us': '400000', '/sys/fs/cgroup/cpu/cpu.cfs_period_us': '100000' };
    expect(cgroupCpus(files(v1))).toBe(4);
    expect(cgroupCpus(files({ ...v1, '/sys/fs/cgroup/cpu/cpu.cfs_quota_us': '-1' }))).toBeUndefined();
    expect(cgroupCpus(files({}))).toBeUndefined();
  });
  it('memory: the cgroup limit when below the host RAM', () => {
    expect(memoryBytes(files({ '/sys/fs/cgroup/memory.max': String(6 * GiB) }), 16 * GiB)).toBe(6 * GiB);
    expect(memoryBytes(files({ '/sys/fs/cgroup/memory.max': 'max' }), 16 * GiB)).toBe(16 * GiB);
    expect(memoryBytes(files({ '/sys/fs/cgroup/memory/memory.limit_in_bytes': '9223372036854771712' }), 8 * GiB)).toBe(
      8 * GiB,
    );
  });
});

describe('e2e load factor (VM-560)', () => {
  it('is 1 while the workers leave CPUs free, grows with workers per CPU, capped at 4', () => {
    expect(e2eLoad(1, 8)).toBe(1);
    expect(e2eLoad(2, 8)).toBe(1);
    expect(e2eLoad(4, 8)).toBe(1.5);
    expect(e2eLoad(8, 8)).toBe(3);
    expect(e2eLoad(3, 4)).toBe(2.3);
    expect(e2eLoad(16, 4)).toBe(4);
    expect(e2eLoad(0, 0)).toBe(3);
  });
  it('counts the CPUs like testWorkers', () => {
    expect(testCpus({ available: 16, cpus: 8 }, {})).toEqual({ cpus: 8, source: 'CPU quota' });
    expect(testCpus({ available: 4, cpus: undefined }, {})).toEqual({ cpus: 4, source: 'CPUs' });
    // VM-1041: the run's CPU limit from the node caps it (whole CPUs); a wider or invalid value does not.
    expect(testCpus({ available: 16, cpus: undefined }, { VIBEM_RUN_CPUS: '2.5' })).toEqual({
      cpus: 2,
      source: 'run CPU limit',
    });
    expect(testCpus({ available: 4, cpus: undefined }, { VIBEM_RUN_CPUS: '8' })).toEqual({ cpus: 4, source: 'CPUs' });
    expect(testCpus({ available: 4, cpus: undefined }, { VIBEM_RUN_CPUS: 'x' }).cpus).toBe(4);
    expect(testCpus({ available: 4, cpus: undefined }, { VIBEM_RUN_CPUS: '0.5' }).cpus).toBe(4);
  });
});
