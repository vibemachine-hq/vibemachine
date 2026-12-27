// Node page › Resources (VM-2799): the numbers of the table and which of them the owner set.
import { describe, expect, it } from 'vitest';
import { dockerSize, isResourceSet, resourceNumber } from './NodeResourcesCard.js';

describe('resource table', () => {
  it('memory and disk in GB and CPU with one decimal, PIDs whole, – for none', () => {
    expect(resourceNumber('memory', 806)).toBe('0.8');
    expect(resourceNumber('memory', 7258)).toBe('7.1');
    expect(resourceNumber('disk', 448.8)).toBe('448.8');
    expect(resourceNumber('disk', 20)).toBe('20.0');
    expect(resourceNumber('cpus', 4)).toBe('4.0');
    expect(resourceNumber('pids', 8192)).toBe('8192');
    expect(resourceNumber('memory', null)).toBe('–');
  });

  it('writes Docker’s total as docker system df does (VM-3077)', () => {
    expect(dockerSize(113_964.8)).toBe('119.5 GB');
    expect(dockerSize(318)).toBe('333.4 MB');
  });

  it('knows the numbers set on the node', () => {
    expect(isResourceSet({ allocatable: { cpus: 3 } }, 'allocatable', 'cpus')).toBe(true);
    expect(isResourceSet({ limits_per_run_max: { memory_mb: 4096 } }, 'perRunMax', 'memory')).toBe(true);
    expect(isResourceSet({}, 'reserve', 'cpus')).toBe(false);
  });
});
